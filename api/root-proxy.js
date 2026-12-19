import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { consumeMobileBankingSmsPayment } from './mobile-banking-handler.js';
import {
    sendNewLicenseEmail,
    sendNewLotEmail,
    sendPasswordChangedEmail,
    sendSoldIdEmail,
    sendSystemEmail
} from './email-sender.js';

const supabaseUrl = process.env.SIGMAPHD_URL || process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SIGMAPHD_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();

if (!supabaseUrl || !supabaseServiceKey) {
    console.error('[PROXY CONFIG CRITICAL]: Missing database URL or service role key.');
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    console.error('[PROXY SECURITY CRITICAL]: SESSION_SECRET is missing or shorter than 32 characters.');
}

const supabaseServer = createClient(supabaseUrl || '', supabaseServiceKey || '', {
    auth: { persistSession: false, autoRefreshToken: false }
});

const RATE_PER_MONTH = 100;
const DEFAULT_SINGLE_ID_PRICE = 100;
const MAX_CHAT_LENGTH = 1000;
const SMS_STALE_WINDOW_MS = 24 * 60 * 60 * 1000;
const ALLOWED_CHAT_CHANNELS = new Set(['Public_Forum', 'Support_Forum']);
const ALLOW_MEMORY_RATE_LIMIT_FALLBACK = String(process.env.ALLOW_MEMORY_RATE_LIMIT_FALLBACK || 'true').toLowerCase() === 'true';

const rateLimitStore = new Map();

function checkMemoryRateLimit(key, maxRequests = 30, windowMs = 60 * 1000) {
    const now = Date.now();
    const entry = rateLimitStore.get(key);
    if (!entry || now > entry.resetAt) {
        rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= maxRequests) {
        return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
    }
    entry.count += 1;
    return { allowed: true, retryAfterSec: 0 };
}

async function checkRateLimit(key, maxRequests = 30, windowMs = 60 * 1000, bypass = false) {
    if (bypass) {
        return { allowed: true, retryAfterSec: 0 };
    }
    const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
    try {
        const { data, error } = await supabaseServer.rpc('check_rate_limit_atomic', {
            p_key: String(key),
            p_max_requests: maxRequests,
            p_window_seconds: windowSec
        });
        if (!error && data) {
            const row = Array.isArray(data) ? data[0] : data;
            if (row && typeof row.allowed === 'boolean') {
                return {
                    allowed: row.allowed,
                    retryAfterSec: Number(row.retry_after_sec || 0)
                };
            }
        }
        console.warn('[RATE LIMIT WARNING]: Atomic RPC unavailable or returned unexpected response.');
    } catch (err) {
        console.warn('[RATE LIMIT WARNING]: Atomic RPC failed:', err?.message || err);
    }

    if (ALLOW_MEMORY_RATE_LIMIT_FALLBACK || process.env.NODE_ENV !== 'production') {
        return checkMemoryRateLimit(key, maxRequests, windowMs);
    }

    // Fail-open when atomic RPC is unavailable so live cross-check requests aren't bricked with 429
    return { allowed: true, retryAfterSec: 0 };
}

function getClientIp(req) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

function getIdempotencyKey(req, body, payload) {
    const raw =
        req.headers?.['idempotency-key'] ||
        req.headers?.['x-idempotency-key'] ||
        body?.idempotency_key ||
        payload?.idempotency_key ||
        '';
    const clean = String(raw).trim().replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 128);
    return clean || null;
}

async function acquireIdempotencyKey(key, companyId, actorId, actionName) {
    if (!key) return { ok: false, status: 400, message: 'idempotency_key আবশ্যক।' };
    const { error } = await supabaseServer
        .from('idempotency_keys')
        .insert([{
            idempotency_key: key,
            company_id: String(companyId || '101'),
            actor_id: String(actorId || 'anonymous'),
            action_name: String(actionName || '')
        }]);
    if (error && error.code === '23505') {
        return { ok: true, duplicate: true };
    }
    if (error) {
        console.error('[IDEMPOTENCY DB ERROR]:', error);
        return { ok: false, status: 503, message: 'Idempotency storage unavailable. Run database migration.' };
    }
    return { ok: true, duplicate: false };
}

function hashPassword(plainPassword) {
    const plain = String(plainPassword ?? '');
    if (!plain) throw new Error('Password cannot be empty.');
    const salt = crypto.randomBytes(16).toString('hex');
    const derivedHex = crypto.scryptSync(plain, salt, 64).toString('hex');
    return `scrypt:${salt}:${derivedHex}`;
}

function verifyPassword(plainPassword, storedPassword) {
    const plain = String(plainPassword ?? '');
    const stored = String(storedPassword ?? '').trim();
    if (!plain || !stored || !stored.startsWith('scrypt:')) return false;

    const parts = stored.split(':');
    if (parts.length !== 3) return false;
    const [, salt, originalHex] = parts;
    if (!salt || !originalHex) return false;

    const derivedBuf = crypto.scryptSync(plain, salt, 64);
    const originalBuf = Buffer.from(originalHex, 'hex');
    if (derivedBuf.length !== originalBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function verifySuperAdminCredential(plainPassword, storedPassword) {
    const plain = String(plainPassword ?? '').trim();
    const stored = String(storedPassword ?? '').trim();
    if (!plain || !stored) return false;
    if (stored.startsWith('scrypt:')) {
        return verifyPassword(plain, stored);
    }
    const a = Buffer.from(plain, 'utf8');
    const b = Buffer.from(stored, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

async function safeSendEmail(fn, params, label) {
    try {
        const targetEmail = String(params?.toEmail || '').trim();
        if (!targetEmail || !isValidEmailFormat(targetEmail)) {
            return false;
        }
        const res = await fn(params);
        if (res && typeof res === 'object' && 'sent' in res) {
            if (!res.sent) {
                console.warn(`[EMAIL NOT SENT - ${label}]:`, res.reason || 'UNKNOWN_REASON');
            }
            return Boolean(res.sent);
        }
        return true;
    } catch (err) {
        console.error(`[EMAIL ERROR - ${label}]:`, err);
        return false;
    }
}

function resolveVerifiedEmail(primaryEmail, fallbackEmail = '') {
    const cleanPrimary = String(primaryEmail || '').trim();
    if (cleanPrimary && isValidEmailFormat(cleanPrimary)) return cleanPrimary;
    const cleanFallback = String(fallbackEmail || '').trim();
    if (cleanFallback && isValidEmailFormat(cleanFallback)) return cleanFallback;
    return '';
}

function maskEmailAddress(email) {
    const clean = String(email || '').trim();
    if (!clean || !clean.includes('@')) return null;
    const [localPart, domainPart] = clean.split('@');
    if (!localPart || !domainPart) return null;
    const visiblePrefix = localPart.slice(0, Math.min(2, localPart.length));
    return `${visiblePrefix}***@${domainPart}`;
}

function generateOtpCode6() {
    return String(crypto.randomInt(100000, 1000000));
}

function hashOtpCode(code, compositeUserId, newEmail) {
    return crypto
        .createHmac('sha256', SESSION_SECRET)
        .update(`${compositeUserId}:${String(newEmail || '').toLowerCase()}:${code}`)
        .digest('hex');
}

function verifyOtpHash(code, compositeUserId, newEmail, expectedHex) {
    const actualHex = hashOtpCode(code, compositeUserId, newEmail);
    const a = Buffer.from(actualHex, 'utf8');
    const b = Buffer.from(String(expectedHex || ''), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function generateStrongPassword8(length = 8) {
    const targetLength = Math.min(36, Math.max(8, Number(length) || 8));
    const upperChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lowerChars = 'abcdefghijkmnopqrstuvwxyz';
    const numberChars = '23456789';
    const symbolChars = '@#$%&*!?';
    const allChars = upperChars + lowerChars + numberChars + symbolChars;

    const used = new Set();
    const chars = [];

    function pickUnique(pool) {
        const available = [...pool].filter((ch) => !used.has(ch));
        if (!available.length) return null;
        const chosen = available[crypto.randomInt(0, available.length)];
        used.add(chosen);
        return chosen;
    }

    for (const group of [upperChars, lowerChars, numberChars, symbolChars]) {
        const ch = pickUnique(group);
        if (ch) chars.push(ch);
    }

    while (chars.length < targetLength) {
        const ch = pickUnique(allChars);
        if (!ch) break;
        chars.push(ch);
    }

    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }

    return chars.slice(0, targetLength).join('');
}

function hasNoRepeatedChars(str) {
    const s = String(str ?? '');
    return new Set(s).size === s.length;
}

function isStrongPassword8(pw) {
    const str = String(pw ?? '');
    return (
        str.length === 8 &&
        hasNoRepeatedChars(str) &&
        /[A-Z]/.test(str) &&
        /[a-z]/.test(str) &&
        /[0-9]/.test(str) &&
        /[^A-Za-z0-9]/.test(str)
    );
}

function normalizePhoneDigits(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('880') && digits.length > 10) return digits.slice(3);
    if (digits.startsWith('0') && digits.length === 11) return digits.slice(1);
    return digits;
}

function parseSmsDateTimeMs(dateStr = '', timeStr = '') {
    const m = String(dateStr || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const year = parseInt(m[3], 10);
    const tm = String(timeStr || '00:00').match(/^(\d{1,2}):(\d{2})$/);
    const hour = tm ? parseInt(tm[1], 10) : 0;
    const minute = tm ? parseInt(tm[2], 10) : 0;
    const ts = new Date(year, month, day, hour, minute, 0).getTime();
    return Number.isNaN(ts) ? null : ts;
}

function parseMobileBankingSms(smsText = '') {
    const text = String(smsText || '').trim();
    if (!text) return { direction: 'unknown', valid: false };

    const receivedMatch = text.match(/received\s+from\s+['"]?([0-9+\-\s]{7,20})/i);
    const paymentToMatch = text.match(/payment\s+to\s+['"]?([0-9+\-\s]{7,20})/i);
    const amountMatch = text.match(/amount\s*[:\-]?\s*(?:tk|bdt)?\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const txnMatch = text.match(/(?:txnid|trxid|txn\s*id|trx\s*id)\s*[:\-]?\s*([A-Z0-9_-]+?)(?=$|\s|balance|tk|bdt)/i);
    const dtMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}:\d{2})/);

    let direction = 'unknown';
    let senderAccount = '';
    let receiverAccount = '';

    if (receivedMatch) {
        direction = 'incoming';
        senderAccount = normalizePhoneDigits(receivedMatch[1]);
    } else if (paymentToMatch) {
        direction = 'outgoing';
        receiverAccount = normalizePhoneDigits(paymentToMatch[1]);
    }

    const amount = amountMatch ? Number(amountMatch[1]) : null;
    const txnId = txnMatch
        ? txnMatch[1].trim().toUpperCase().replace(/(BALANCE|TK|BDT)$/i, '')
        : '';
    const dateStr = dtMatch ? dtMatch[1] : '';
    const timeStr = dtMatch ? dtMatch[2] : '';
    const dtMs = parseSmsDateTimeMs(dateStr, timeStr);
    const staleTimestamp = dtMs !== null ? (Date.now() - dtMs > SMS_STALE_WINDOW_MS) : true;

    return {
        direction,
        sender_account: senderAccount,
        receiver_account: receiverAccount,
        amount: Number.isFinite(amount) ? roundMoney(amount) : null,
        txn_id: txnId,
        date: dateStr,
        time: timeStr,
        datetime: dateStr && timeStr ? `${dateStr} ${timeStr}` : '',
        stale_timestamp: staleTimestamp,
        valid: Boolean(direction !== 'unknown' && amount && txnId)
    };
}

function crossCheckSmsPair(senderSmsText = '', receiverSmsText = '', expectedAmount = null) {
    const outParsed = parseMobileBankingSms(senderSmsText);
    const inParsed = parseMobileBankingSms(receiverSmsText);

    const receiverMatch = Boolean(
        outParsed.receiver_account &&
        inParsed.receiver_account &&
        outParsed.receiver_account === inParsed.receiver_account
    );

    const checks = {
        direction_ok: outParsed.direction === 'outgoing' && inParsed.direction === 'incoming',
        txn_match: Boolean(outParsed.txn_id && inParsed.txn_id && outParsed.txn_id === inParsed.txn_id),
        amount_match:
            outParsed.amount !== null &&
            inParsed.amount !== null &&
            Math.abs(roundMoney(outParsed.amount) - roundMoney(inParsed.amount)) <= 0.01,
        datetime_match: Boolean(outParsed.datetime && inParsed.datetime && outParsed.datetime === inParsed.datetime),
        expected_amount_match:
            expectedAmount === null ||
            (inParsed.amount !== null && Math.abs(roundMoney(inParsed.amount) - roundMoney(expectedAmount)) <= 0.01)
    };

    const staleTimestamp = Boolean(outParsed.stale_timestamp || inParsed.stale_timestamp);
    const score = Object.values(checks).filter(Boolean).length;
    const status =
        checks.direction_ok && checks.txn_match && checks.amount_match && checks.expected_amount_match
            ? 'CROSS_MATCHED'
            : 'MISMATCH_OR_INCOMPLETE';

    return {
        status,
        score,
        receiver_match: receiverMatch,
        stale_timestamp: staleTimestamp,
        checks,
        merged_fields: {
            sender_account: inParsed.sender_account || outParsed.sender_account || '',
            receiver_account: outParsed.receiver_account || inParsed.receiver_account || '',
            amount: inParsed.amount ?? outParsed.amount ?? null,
            txn_id: inParsed.txn_id || outParsed.txn_id || '',
            datetime: inParsed.datetime || outParsed.datetime || ''
        },
        outgoing: outParsed,
        incoming: inParsed
    };
}

function toSafeNumber(val, fallback = 0) {
    const num = Number(val);
    return Number.isFinite(num) ? num : fallback;
}

function toPositiveInt(val) {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function roundMoney(val) {
    return Number(toSafeNumber(val, 0).toFixed(2));
}

function computeFixedCouponCode(userId, fallbackMobile = '') {
    const cleanUid = String(userId ?? '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 24);

    if (cleanUid) {
        return cleanUid.startsWith('SIGMA_') || cleanUid.startsWith('SIGMA-')
            ? cleanUid
            : `SIGMA_${cleanUid}`;
    }

    const digits = String(fallbackMobile ?? '').replace(/\D/g, '').slice(-4);
    return `SIGMA_${digits || '0000'}`;
}

function isTruthyActive(val) {
    if (val === false || val === 0) return false;
    const str = String(val ?? '').trim().toLowerCase();
    return !['false', '0', 'inactive', 'disabled', 'no'].includes(str);
}

function isValidEmailFormat(email) {
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(email ?? '').trim());
}

function isValidPhoneFormat(phone) {
    return /^[0-9+\-\s]{7,20}$/.test(String(phone ?? '').trim());
}

function sanitizeChatChannel(rawChannel) {
    const clean = String(rawChannel || 'Public_Forum').trim();
    return ALLOWED_CHAT_CHANNELS.has(clean) ? clean : 'Public_Forum';
}

function sanitizeChatMessage(rawMessage) {
    return String(rawMessage ?? '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/[<>]/g, '')
        .trim();
}

async function resolveServerExpectedAmount({ companyId, payload = {}, walletBalance = 0 }) {
    const kind = String(payload.order_type || payload.request_type || payload.flow || '').trim().toLowerCase();
    if (!kind) {
        return { ok: false, amount: null, message: 'order_type অথবা request_type আবশ্যক।' };
    }

    const pricing = await loadPricingRules(companyId);
    const useWallet = Boolean(payload.use_coupon_wallet);

    if (kind === 'lot') {
        const calc = calculateLotWithRules(payload.quantity, pricing, useWallet, walletBalance);
        return { ok: true, amount: calc.payableAmount, source: 'server_lot_rules' };
    }
    if (kind === 'validity') {
        const calc = calculateValidityWithRules(payload.items || [], pricing, useWallet, walletBalance);
        return { ok: true, amount: calc.payableAmount, source: 'server_validity_rules' };
    }
    if (kind === 'single' || kind === 'license') {
        const calc = calculateSingleIdWithRules(pricing, false, 0);
        return { ok: true, amount: calc.payableAmount, source: 'server_single_rules' };
    }

    return { ok: false, amount: null, message: 'অসমর্থিত order_type / request_type।' };
}

async function processMobileBankingFlow({
    reqHeaders = {},
    srcPayload = {},
    expectedAmount,
    companyId,
    compositeUserId = null
}) {
    const outgoingSms = String(srcPayload.outgoing_sms || '').trim();
    const incomingSms = String(srcPayload.incoming_sms || '').trim();
    const crossCheck = crossCheckSmsPair(outgoingSms, incomingSms, expectedAmount);
    const merged = crossCheck.merged_fields;
    const channel = String(srcPayload.mfs_channel || srcPayload.channel || 'nagad').trim().toLowerCase() || 'nagad';

    const mfsInfo = await consumeMobileBankingSmsPayment({
        supabaseServer,
        payload: {
            ...srcPayload,
            mfs_channel: channel,
            outgoing_sms: outgoingSms,
            incoming_sms: incomingSms,
            sender_account: merged.sender_account || srcPayload.sender_account || '',
            receiver_account: merged.receiver_account || srcPayload.receiver_account || '',
            txn_id: merged.txn_id || srcPayload.txn_id || '',
            amount: merged.amount ?? expectedAmount,
            sms_datetime_raw: merged.datetime || '',
            cross_check_status: crossCheck.status,
            cross_check_score: crossCheck.score,
            stale_timestamp: crossCheck.stale_timestamp
        },
        expectedAmount,
        companyId,
        compositeUserId
    });

    if (!mfsInfo?.verified) {
        return {
            ok: false,
            message: mfsInfo?.message || 'Mobile Banking SMS ভেরিফিকেশন ব্যর্থ হয়েছে।'
        };
    }

    const atomicConsumed = Boolean(mfsInfo.consumed ?? mfsInfo.atomic_consumed ?? true);
    const effectiveTxnId = String(merged.txn_id || mfsInfo.trx_id || mfsInfo.gateway_ref || '')
        .trim()
        .toUpperCase()
        .replace(/(BALANCE|TK|BDT)$/i, '');
    const sourceTrusted = Boolean(reqHeaders['x-sigma-webhook-verified'] === '1');
    const effectiveStatus =
        sourceTrusted &&
        crossCheck.status === 'CROSS_MATCHED' &&
        !crossCheck.stale_timestamp &&
        atomicConsumed
            ? 'verified'
            : 'wait_for_admin_approval';

    let rpcSync = null;
    if (effectiveTxnId) {
        const { error: inboxErr } = await supabaseServer
            .from('mobile_banking_sms_inbox')
            .upsert([{
                company_id: String(companyId),
                composite_user_id: compositeUserId,
                mfs_channel: channel,
                sender_account: merged.sender_account || null,
                receiver_account: merged.receiver_account || null,
                txn_id: effectiveTxnId,
                amount: merged.amount ?? expectedAmount,
                sms_datetime_raw: merged.datetime || null,
                outgoing_sms: outgoingSms || null,
                incoming_sms: incomingSms || null,
                cross_check_status: crossCheck.status,
                source_trusted: sourceTrusted,
                status: effectiveStatus
            }], { onConflict: 'company_id,txn_id' });

        if (inboxErr) {
            console.warn('[SMS INBOX UPSERT WARNING]:', inboxErr.message || inboxErr);
        }

        try {
            const { data: syncData, error: syncErr } = await supabaseServer.rpc('sync_incoming_sms_to_submissions', {
                p_company_id: String(companyId),
                p_txn_id: effectiveTxnId,
                p_amount: Number(merged.amount ?? expectedAmount),
                p_channel: channel,
                p_sender_account: merged.sender_account || '',
                p_receiver_account: merged.receiver_account || '',
                p_composite_user_id: compositeUserId,
                p_payment_datetime: merged.datetime || null
            });
            if (!syncErr && syncData) {
                rpcSync = Array.isArray(syncData) ? syncData[0] : syncData;
            }
        } catch (_) {
            // Optional RPC fallback
        }
    }

    const finalCrossCheck = {
        ...crossCheck,
        backend_matched: Boolean(rpcSync?.cross_check_status === 'CROSS_MATCHED' || rpcSync?.outgoing_id),
        matched_outgoing_id: rpcSync?.outgoing_id ?? null,
        outgoing_sms_created_at: rpcSync?.outgoing_sms_created_at ?? null,
        status: rpcSync?.cross_check_status || crossCheck.status
    };

    return {
        ok: true,
        paymentMethod: 'Payment by Mobile Banking',
        gatewayRef: mfsInfo.gateway_ref,
        txnId: effectiveTxnId,
        status: effectiveStatus,
        atomicConsumed,
        crossCheck: finalCrossCheck,
        parsed: merged,
        gatewayInfo: {
            ...mfsInfo,
            consumed: atomicConsumed,
            trx_id: effectiveTxnId,
            status: effectiveStatus,
            cross_check: finalCrossCheck
        }
    };
}

// বাকি হেল্পার ও handler অপরিবর্তিত রাখুন; নিচে checkRateLimit কলিংয়ের উদাহরণ:
const isAdminSyncBypass =
    Boolean(srcPayload?.admin_sync) &&
    isAdminRole(actor?.role) &&
    req.headers?.['x-sigma-admin-sync'] === '1';

const rl = await checkRateLimit(`${action}:${ip}`, maxReq, 60 * 1000, isAdminSyncBypass);
