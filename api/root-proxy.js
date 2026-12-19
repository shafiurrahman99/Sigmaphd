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
    if (bypass) return { allowed: true, retryAfterSec: 0 };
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
                return { allowed: row.allowed, retryAfterSec: Number(row.retry_after_sec || 0) };
            }
        }
        console.warn('[RATE LIMIT WARNING]: Atomic RPC unavailable or returned unexpected response.');
    } catch (err) {
        console.warn('[RATE LIMIT WARNING]: Atomic RPC failed:', err?.message || err);
    }

    if (ALLOW_MEMORY_RATE_LIMIT_FALLBACK || process.env.NODE_ENV !== 'production') {
        return checkMemoryRateLimit(key, maxRequests, windowMs);
    }
    return { allowed: true, retryAfterSec: 0 };
}

function getClientIp(req) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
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
    if (error && error.code === '23505') return { ok: true, duplicate: true };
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
    if (stored.startsWith('scrypt:')) return verifyPassword(plain, stored);
    const a = Buffer.from(plain, 'utf8');
    const b = Buffer.from(stored, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

async function safeSendEmail(fn, params, label) {
    try {
        const targetEmail = String(params?.toEmail || '').trim();
        if (!targetEmail || !isValidEmailFormat(targetEmail)) return false;
        const res = await fn(params);
        if (res && typeof res === 'object' && 'sent' in res) {
            if (!res.sent) console.warn(`[EMAIL NOT SENT - ${label}]:`, res.reason || 'UNKNOWN_REASON');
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
    return crypto.createHmac('sha256', SESSION_SECRET).update(`${compositeUserId}:${String(newEmail || '').toLowerCase()}:${code}`).digest('hex');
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
    return str.length === 8 && hasNoRepeatedChars(str) && /[A-Z]/.test(str) && /[a-z]/.test(str) && /[0-9]/.test(str) && /[^A-Za-z0-9]/.test(str);
}

function normalizePhoneDigits(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('880') && digits.length > 10) return digits.slice(3);
    if (digits.startsWith('0') && digits.length === 11) return digits.slice(1);
    return digits;
}

function normalizeTxnId(rawTxn = '') {
    return String(rawTxn || '').trim().toUpperCase().replace(/(BALANCE|TK|BDT)$/i, '');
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
    if (receivedMatch) { direction = 'incoming'; senderAccount = normalizePhoneDigits(receivedMatch[1]); }
    else if (paymentToMatch) { direction = 'outgoing'; receiverAccount = normalizePhoneDigits(paymentToMatch[1]); }

    const amount = amountMatch ? Number(amountMatch[1]) : null;
    const txnId = txnMatch ? normalizeTxnId(txnMatch[1]) : '';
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
    const receiverMatch = Boolean(outParsed.receiver_account && inParsed.receiver_account && outParsed.receiver_account === inParsed.receiver_account);
    const checks = {
        direction_ok: outParsed.direction === 'outgoing' && inParsed.direction === 'incoming',
        txn_match: Boolean(outParsed.txn_id && inParsed.txn_id && outParsed.txn_id === inParsed.txn_id),
        amount_match: outParsed.amount !== null && inParsed.amount !== null && Math.abs(roundMoney(outParsed.amount) - roundMoney(inParsed.amount)) <= 0.01,
        datetime_match: Boolean(outParsed.datetime && inParsed.datetime && outParsed.datetime === inParsed.datetime),
        expected_amount_match: expectedAmount === null || (inParsed.amount !== null && Math.abs(roundMoney(inParsed.amount) - roundMoney(expectedAmount)) <= 0.01)
    };
    const staleTimestamp = Boolean(outParsed.stale_timestamp || inParsed.stale_timestamp);
    const score = Object.values(checks).filter(Boolean).length;
    const status = checks.direction_ok && checks.txn_match && checks.amount_match && checks.expected_amount_match ? 'CROSS_MATCHED' : 'MISMATCH_OR_INCOMPLETE';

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

async function resolveOrderIndependentSmsPair({ companyId, txnId, direction, rawSms, amount, expectedAmount, channel, senderAccount, receiverAccount, smsDatetimeRaw, sourceTrusted }) {
    const cleanTxn = normalizeTxnId(txnId);
    if (!cleanTxn) return null;
    const { data, error } = await supabaseServer.rpc('sms_pair_upsert_and_match', {
        p_company_id: String(companyId || '101'),
        p_txn_id: cleanTxn,
        p_direction: String(direction || 'unknown').toLowerCase(),
        p_raw_sms: String(rawSms || ''),
        p_amount: Number(amount || 0),
        p_expected_amount: expectedAmount != null ? Number(expectedAmount) : null,
        p_channel: String(channel || 'nagad').toLowerCase(),
        p_sender_account: String(senderAccount || ''),
        p_receiver_account: String(receiverAccount || ''),
        p_sms_datetime_raw: String(smsDatetimeRaw || ''),
        p_source_trusted: Boolean(sourceTrusted)
    });
    if (error) {
        console.warn('[SMS PAIR RPC WARNING]:', error.message || error);
        return null;
    }
    return Array.isArray(data) ? data[0] : data;
}

async function consumePaymentOnceIdempotent({ companyId, txnId, channel, amount, compositeUserId, consumedBy }) {
    const cleanTxn = normalizeTxnId(txnId);
    if (!cleanTxn) return { ok: false, alreadyConsumed: false };
    const cid = String(companyId || '101');

    const { data: existingByTxn } = await supabaseServer
        .from('payment_consumptions')
        .select('id, status, consumed_by')
        .eq('company_id', cid)
        .eq('txn_id', cleanTxn)
        .limit(1)
        .maybeSingle();
    if (existingByTxn) return { ok: true, alreadyConsumed: true, row: existingByTxn };

    const { data: existingByRef } = await supabaseServer
        .from('payment_consumptions')
        .select('id, status, consumed_by')
        .eq('company_id', cid)
        .eq('gateway_ref', cleanTxn)
        .limit(1)
        .maybeSingle();
    if (existingByRef) return { ok: true, alreadyConsumed: true, row: existingByRef };

    const { data: inserted, error } = await supabaseServer
        .from('payment_consumptions')
        .insert([{
            company_id: cid,
            txn_id: cleanTxn,
            gateway_ref: cleanTxn,
            payment_method: String(channel || 'nagad').toLowerCase(),
            amount: Number(amount || 0),
            status: 'CONSUMED',
            composite_user_id: compositeUserId || null,
            consumed_by: consumedBy || 'auto_sms_pair',
            consumed_at: new Date().toISOString()
        }])
        .select()
        .maybeSingle();

    if (error && error.code === '23505') return { ok: true, alreadyConsumed: true };
    if (error) console.warn('[CONSUMPTION INSERT WARNING]:', error.message || error);
    return { ok: true, alreadyConsumed: false, row: inserted || null };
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
    const digits = String(fallbackMobile ?? '').replace(/\D/g, '').slice(-4);
    if (digits.length === 4) return `SIGMA_${digits}`;
    const cleanUid = String(userId ?? '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
    if (cleanUid) return cleanUid.startsWith('SIGMA_') || cleanUid.startsWith('SIGMA-') ? cleanUid : `SIGMA_${cleanUid}`;
    return 'SIGMA_0000';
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
    return String(rawMessage ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim();
}

function normalizeOrderKind(payload = {}) {
    const raw = String(payload.order_type || payload.request_type || payload.context_type || payload.flow || '').trim().toUpperCase();
    if (['SINGLE', 'LICENSE', 'NEW_LICENSE', 'MFS_NEW_LICENSE', 'SINGLE_LICENSE'].includes(raw)) return 'single';
    if (['LOT', 'BUY_LOT', 'BULK_LOT'].includes(raw)) return 'lot';
    if (['VALIDITY', 'EXTENSION', 'BUY_VALIDITY', 'VALIDITY_EXTENSION'].includes(raw)) return 'validity';
    return '';
}

function mapKindToContextType(kind, channel = 'nagad') {
    if (kind === 'lot') return 'BUY_LOT';
    if (kind === 'validity') return 'BUY_VALIDITY';
    if (kind === 'single') return channel === 'mfs' ? 'MFS_NEW_LICENSE' : 'NEW_LICENSE';
    return 'GENERAL';
}

async function rollbackMobileBankingSideEffects({ companyId, txnId, gatewayRef, reason }) {
    const cleanTxn = normalizeTxnId(txnId || gatewayRef || '');
    if (!cleanTxn) return;
    const cid = String(companyId || '101');
    try {
        await supabaseServer.from('payment_consumptions')
            .update({ status: 'ROLLED_BACK', notes: String(reason || 'tx_rollback').slice(0, 250) })
            .eq('company_id', cid).eq('txn_id', cleanTxn).eq('consumed_by', 'auto_sms_pair');
    } catch (err) { console.warn('[ROLLBACK CONSUMPTION WARN]:', err?.message || err); }
    try {
        await supabaseServer.from('mobile_banking_sms_inbox')
            .update({ status: 'rolled_back', notes: String(reason || 'tx_rollback').slice(0, 250), updated_at: new Date().toISOString() })
            .eq('company_id', cid).eq('txn_id', cleanTxn);
    } catch (err) { console.warn('[ROLLBACK INBOX WARN]:', err?.message || err); }
}

async function refundWalletAtomic(accountId, amount) {
    const amt = roundMoney(amount);
    if (!accountId || !(amt > 0)) return false;
    const { error } = await supabaseServer.rpc('refund_wallet_balance_atomic', {
        p_account_id: accountId,
        p_refund_amount: amt
    });
    if (!error) return true;
    const { data: acc } = await supabaseServer.from('accounts_master').select('wallet_balance').eq('id', accountId).single();
    if (!acc) return false;
    const nextBal = roundMoney(Number(acc.wallet_balance || 0) + amt);
    const { error: updErr } = await supabaseServer.from('accounts_master').update({ wallet_balance: nextBal }).eq('id', accountId);
    return !updErr;
}

async function resolveServerExpectedAmount({ companyId, payload = {}, walletBalance = 0 }) {
    const kind = normalizeOrderKind(payload);
    if (!kind) return { ok: false, amount: null, message: 'order_type অথবা request_type আবশ্যক।' };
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
    const calc = calculateSingleIdWithRules(pricing, false, 0);
    return { ok: true, amount: calc.payableAmount, source: 'server_single_rules' };
}

async function processMobileBankingFlow({ reqHeaders = {}, srcPayload = {}, expectedAmount, companyId, compositeUserId = null }) {
    const outgoingSms = String(srcPayload.outgoing_sms || '').trim();
    const incomingSms = String(srcPayload.incoming_sms || '').trim();
    const crossCheck = crossCheckSmsPair(outgoingSms, incomingSms, expectedAmount);
    const merged = crossCheck.merged_fields;
    const channel = String(srcPayload.mfs_channel || srcPayload.channel || 'nagad').trim().toLowerCase() || 'nagad';
    const sourceTrusted = Boolean(reqHeaders['x-sigma-webhook-verified'] === '1');
    const contextType = String(srcPayload.context_type || 'GENERAL').trim().toUpperCase();

    const mfsInfo = await consumeMobileBankingSmsPayment({
        supabaseServer,
        payload: {
            ...srcPayload,
            mfs_channel: channel,
            payment_method: channel,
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
        return { ok: false, message: mfsInfo?.message || 'Mobile Banking SMS ভেরিফিকেশন ব্যর্থ হয়েছে।' };
    }

    const atomicConsumed = Boolean(mfsInfo.consumed ?? mfsInfo.atomic_consumed ?? true);
    const effectiveTxnId = normalizeTxnId(merged.txn_id || mfsInfo.trx_id || mfsInfo.gateway_ref || '');
    const outParsed = parseMobileBankingSms(outgoingSms);
    const inParsed = parseMobileBankingSms(incomingSms);
    const activeSmsParsed = inParsed.valid ? inParsed : outParsed;
    const smsDirection = inParsed.valid ? 'incoming' : (outParsed.valid ? 'outgoing' : 'unknown');

    const pairResult = effectiveTxnId
        ? await resolveOrderIndependentSmsPair({
            companyId,
            txnId: effectiveTxnId,
            direction: smsDirection,
            rawSms: incomingSms || outgoingSms || '',
            amount: activeSmsParsed.amount ?? merged.amount ?? expectedAmount,
            expectedAmount,
            channel,
            senderAccount: merged.sender_account || srcPayload.sender_account || '',
            receiverAccount: merged.receiver_account || srcPayload.receiver_account || '',
            smsDatetimeRaw: merged.datetime || '',
            sourceTrusted
        })
        : null;

    const autoApproved = Boolean(pairResult?.auto_approved && !pairResult?.already_consumed);
    const effectiveStatus = autoApproved
        ? 'verified'
        : (sourceTrusted && crossCheck.status === 'CROSS_MATCHED' && !crossCheck.stale_timestamp && atomicConsumed
            ? 'verified'
            : 'wait_for_admin_approval');

    let rpcSync = null;
    if (effectiveTxnId) {
        const { error: inboxErr } = await supabaseServer
            .from('mobile_banking_sms_inbox')
            .upsert([{
                company_id: String(companyId),
                composite_user_id: compositeUserId,
                payment_method: channel,
                context_type: contextType,
                sender_account: merged.sender_account || null,
                receiver_account: merged.receiver_account || null,
                txn_id: effectiveTxnId,
                amount: merged.amount ?? expectedAmount,
                sms_datetime_raw: merged.datetime || null,
                outgoing_sms: outgoingSms || null,
                incoming_sms: incomingSms || null,
                cross_check_status: pairResult?.pair_status || crossCheck.status,
                source_trusted: sourceTrusted,
                status: effectiveStatus
            }], { onConflict: 'company_id,txn_id' });
        if (inboxErr) console.warn('[SMS INBOX UPSERT WARNING]:', inboxErr.message || inboxErr);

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
            if (!syncErr && syncData) rpcSync = Array.isArray(syncData) ? syncData[0] : syncData;
        } catch (_) {}
    }

    const finalCrossCheck = {
        ...crossCheck,
        backend_matched: Boolean(autoApproved || rpcSync?.cross_check_status === 'CROSS_MATCHED' || rpcSync?.outgoing_id),
        matched_outgoing_id: rpcSync?.outgoing_id ?? null,
        outgoing_sms_created_at: rpcSync?.outgoing_sms_created_at ?? null,
        pair_status: pairResult?.pair_status || crossCheck.status,
        status: autoApproved ? 'AUTO_APPROVED' : (rpcSync?.cross_check_status || crossCheck.status)
    };

    return {
        ok: true,
        paymentMethod: 'Payment by Mobile Banking',
        gatewayRef: mfsInfo.gateway_ref,
        txnId: effectiveTxnId,
        status: effectiveStatus,
        autoApproved,
        pairResult,
        atomicConsumed,
        crossCheck: finalCrossCheck,
        parsed: merged,
        gatewayInfo: { ...mfsInfo, consumed: atomicConsumed, trx_id: effectiveTxnId, status: effectiveStatus, cross_check: finalCrossCheck }
    };
}

function signSessionToken(payloadObj) {
    const data = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [data, sig] = parts;
    if (!data || !sig) return null;
    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
        return parsed;
    } catch (_) { return null; }
}

function isAdminRole(role) {
    return ['Admin', 'SuperAdmin'].includes(String(role || ''));
}

function assertAdminScope(actor, requestedCompanyId) {
    const role = String(actor?.role || '');
    if (!['Admin', 'SuperAdmin'].includes(role)) return { ok: false, status: 403, message: 'Forbidden: Admin access required.' };
    if (role !== 'SuperAdmin') {
        const actorCid = String(actor.company_id || '').trim();
        const reqCid = String(requestedCompanyId || '').trim();
        if (!actorCid) return { ok: false, status: 403, message: 'Forbidden: Missing company scope.' };
        if (reqCid && actorCid !== reqCid) return { ok: false, status: 403, message: 'Forbidden: Company scope mismatch.' };
    }
    return { ok: true };
}

function resolveCompanyScope(actor, requestedCompanyId, fallbackCompanyId = '101') {
    const actorCid = String(actor?.company_id || '').trim();
    const reqCid = String(requestedCompanyId || '').trim();
    const fbCid = String(fallbackCompanyId || '101').trim() || '101';
    if (actor?.role === 'SuperAdmin') return reqCid || actorCid || fbCid;
    return actorCid || reqCid || fbCid;
}

function normalizeLoanStatus(rawStatus, settledDate = null) {
    const clean = String(rawStatus ?? '').trim().toLowerCase();
    if (clean === 'paid' || clean === 'settled' || clean === 'completed') return 'Paid';
    if (clean === 'due received' || clean === 'received') return 'Due Received';
    if (settledDate && String(settledDate).trim() !== '' && clean !== 'due') return 'Paid';
    return 'Due';
}

function normalizeIncomeExpenseType(rawType) {
    const clean = String(rawType ?? 'income').trim().toLowerCase();
    if (clean === 'expense') return 'expense';
    if (clean === 'invest' || clean === 'investment') return 'invest';
    if (clean === 'incomededuction' || clean === 'income_deduction') return 'incomededuction';
    return 'income';
}

function buildProxyMonthlySummary(incomeExpenseRows = [], dailyExpenseRows = []) {
    const buckets = new Map();
    const seenExpenseIds = new Set();
    const getBucket = (rawDate) => {
        const match = String(rawDate || '').trim().match(/^(\d{4})[-/](\d{1,2})/);
        const period = match ? `${match[1]}-${String(parseInt(match[2], 10)).padStart(2, '0')}` : 'Unknown';
        if (!buckets.has(period)) buckets.set(period, { period, total_income: 0, total_expense: 0, total_invest: 0, net_surplus: 0 });
        return buckets.get(period);
    };
    for (const row of (Array.isArray(incomeExpenseRows) ? incomeExpenseRows : [])) {
        const type = normalizeIncomeExpenseType(row.income_expense_type || row.entry_type || 'income');
        const status = String(row.income_expense_status || row.status || 'Paid').trim().toLowerCase();
        const amt = toSafeNumber(row.income_expense_amount ?? row.amount ?? 0, 0);
        const b = getBucket(row.income_expense_date || row.entry_date || row.date);
        if (type === 'income') b.total_income += amt;
        else if (type === 'incomededuction') b.total_income -= amt;
        else if (type === 'expense' && status === 'paid') {
            if (row.id != null) seenExpenseIds.add(String(row.id));
            b.total_expense += amt;
        } else if (type === 'invest') b.total_invest += amt;
    }
    for (const exp of (Array.isArray(dailyExpenseRows) ? dailyExpenseRows : [])) {
        if (exp.id != null && seenExpenseIds.has(String(exp.id))) continue;
        const status = String(exp.income_expense_status || exp.status || 'Paid').trim().toLowerCase();
        if (status === 'paid') {
            const amt = toSafeNumber(exp.income_expense_amount ?? exp.amount ?? 0, 0);
            const b = getBucket(exp.income_expense_date || exp.expense_date || exp.date);
            b.total_expense += amt;
        }
    }
    return Array.from(buckets.values()).sort((a, b) => b.period.localeCompare(a.period)).map((b) => ({
        period: b.period,
        total_income: roundMoney(b.total_income),
        total_expense: roundMoney(b.total_expense),
        total_invest: roundMoney(b.total_invest),
        net_surplus: roundMoney(b.total_income - b.total_expense + b.total_invest)
    }));
}

async function fetchMonthlySummaryWithFallback(compositeUserId, incExpRows = [], marketExpRows = []) {
    const { data, error } = await supabaseServer.rpc('get_monthly_summary', { p_composite_user_id: compositeUserId });
    if (!error && Array.isArray(data)) {
        return data.map((row) => ({
            period: String(row.period || 'Unknown'),
            total_income: roundMoney(row.total_income),
            total_expense: roundMoney(row.total_expense),
            total_invest: roundMoney(row.total_invest),
            net_surplus: roundMoney(row.net_surplus)
        }));
    }
    return buildProxyMonthlySummary(incExpRows, marketExpRows);
}

function getValidityExpiryMs(accountRow = {}) {
    if (accountRow.validity_expires_at) {
        const ts = new Date(accountRow.validity_expires_at).getTime();
        if (!Number.isNaN(ts)) return ts;
    }
    if (accountRow.activated_at) {
        const baseTs = new Date(accountRow.activated_at).getTime();
        const days = toSafeNumber(accountRow.validity_days, 0);
        if (!Number.isNaN(baseTs) && days > 0) return baseTs + days * 24 * 60 * 60 * 1000;
    }
    return 0;
}

function getValidityStateMeta(accountRow = {}) {
    const expiryMs = getValidityExpiryMs(accountRow);
    const isExpired = !expiryMs || Date.now() >= expiryMs;
    const pendingDays = Math.max(0, toSafeNumber(accountRow.pending_validity_days, 0));
    const rawApproval = String(accountRow.validity_approval_status || '').trim();
    const awaitingApproval = rawApproval === 'Admin Approval' || pendingDays > 0;
    const approvalStatus = awaitingApproval ? 'Admin Approval' : (rawApproval || 'NONE');
    return {
        expiryMs,
        validityExpiresAt: expiryMs > 0 ? new Date(expiryMs).toISOString() : null,
        isExpired,
        pendingDays,
        approvalStatus,
        awaitingApproval,
        openExtendValidityModal: Boolean(isExpired && !awaitingApproval),
        openValidityModal: Boolean(isExpired),
        modalType: isExpired ? (awaitingApproval ? 'approval_wait' : 'extend_validity') : 'none',
        modalAction: isExpired ? 'OPEN_EXTEND_VALIDITY_MODAL' : 'NONE'
    };
}

async function loadPricingRules(companyId = '101') {
    const cid = String(companyId || '101').trim() || '101';
    const { data, error } = await supabaseServer.from('pricing_rules').select('*').eq('company_id', cid).order('target_value', { ascending: true });
    if (error || !Array.isArray(data)) return { vatPct: 0, calcMode: 'AFTER_WALLET', validityRules: [], lotRules: [], singleRule: null };
    const rows = data.filter((r) => isTruthyActive(r.is_active));
    const vatRow = rows.find((r) => String(r.rule_type || '').trim().toUpperCase() === 'VAT');
    const validityRules = rows.filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'VALIDITY').map((r) => ({ ...r, target_value: Math.max(0, toSafeNumber(r.target_value, 0)), rate_pct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))), base_amount: Math.max(0, toSafeNumber(r.base_amount, 0)) })).sort((a, b) => a.target_value - b.target_value);
    const lotRules = rows.filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'LOT').map((r) => ({ ...r, target_value: Math.max(0, toSafeNumber(r.target_value, 0)), rate_pct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))), base_amount: Math.max(0, toSafeNumber(r.base_amount, 0)) })).sort((a, b) => b.target_value - a.target_value);
    const rawSingleRule = rows.find((r) => String(r.rule_type || '').trim().toUpperCase() === 'SINGLE') || null;
    const singleRule = rawSingleRule ? { ...rawSingleRule, target_value: Math.max(0, toSafeNumber(rawSingleRule.target_value, 0)), rate_pct: Math.min(100, Math.max(0, toSafeNumber(rawSingleRule.rate_pct, 0))), base_amount: Math.max(0, toSafeNumber(rawSingleRule.base_amount, 0)) } : null;
    return { vatPct: Math.min(100, Math.max(0, toSafeNumber(vatRow?.rate_pct, 0))), calcMode: 'AFTER_WALLET', validityRules, lotRules, singleRule };
}

function finalizePricingTotals(subtotalRaw, pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const subtotal = Math.max(0, roundMoney(subtotalRaw));
    const safeWallet = Math.max(0, roundMoney(walletBalance));
    const walletDeducted = useCouponWallet ? roundMoney(Math.min(safeWallet, subtotal)) : 0;
    const afterWalletAmount = Math.max(0, roundMoney(subtotal - walletDeducted));
    const vatPct = Math.min(100, Math.max(0, toSafeNumber(pricing.vatPct, 0)));
    const vatAmount = roundMoney((afterWalletAmount * vatPct) / 100);
    const payableAmount = roundMoney(afterWalletAmount + vatAmount);
    return { subtotal, walletDeducted, afterWalletAmount, vatPct, vatAmount, payableAmount, calcMode: 'AFTER_WALLET' };
}

function calculateValidityWithRules(cartItems = [], pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const ruleMap = new Map();
    for (const r of (pricing.validityRules || [])) {
        const key = Math.max(0, parseInt(r.target_value, 10) || 0);
        if (key > 0) ruleMap.set(key, { discountPct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))), baseAmount: Math.max(0, toSafeNumber(r.base_amount, 0)), label: String(r.label || '').trim() });
    }
    let totalDays = 0, baseTotal = 0, discountTotal = 0;
    const items = (Array.isArray(cartItems) ? cartItems : []).map((item) => {
        const rawDays = parseInt(item?.days, 10);
        const months = Math.max(1, parseInt(item?.months, 10) || 1);
        const qty = Math.min(100, Math.max(1, parseInt(item?.qty, 10) || 1));
        const unitDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : months * 30;
        const days = unitDays * qty;
        const matchedRule = ruleMap.get(unitDays) || ruleMap.get(months * 30) || ruleMap.get(days) || null;
        const discountPct = matchedRule ? matchedRule.discountPct : 0;
        const unitBase = matchedRule && matchedRule.baseAmount > 0 ? matchedRule.baseAmount : (unitDays / 30) * RATE_PER_MONTH;
        const itemBase = roundMoney(unitBase * qty);
        const itemDiscount = roundMoney((itemBase * discountPct) / 100);
        const subtotal = Math.max(0, roundMoney(itemBase - itemDiscount));
        totalDays += days; baseTotal += itemBase; discountTotal += itemDiscount;
        return { months: Math.max(1, Math.round(unitDays / 30)), qty, days, label: matchedRule?.label || `${unitDays} Days`, discountPct, baseAmount: itemBase, discountAmount: itemDiscount, subtotal };
    });
    const cleanBaseTotal = roundMoney(baseTotal);
    const cleanDiscountTotal = roundMoney(discountTotal);
    const totals = finalizePricingTotals(Math.max(0, cleanBaseTotal - cleanDiscountTotal), pricing, useCouponWallet, walletBalance);
    return { items, totalDays, baseTotal: cleanBaseTotal, discountTotal: cleanDiscountTotal, ...totals };
}

function calculateLotWithRules(quantity = 10, pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const parsedQty = parseInt(quantity, 10);
    const qty = Math.min(2000, Math.max(1, Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1));
    const sortedSlabs = [...(pricing.lotRules || [])].sort((a, b) => toSafeNumber(b.target_value, 0) - toSafeNumber(a.target_value, 0));
    const matchedSlab = sortedSlabs.find((s) => qty >= toSafeNumber(s.target_value, 0)) || null;
    const discountPct = matchedSlab ? Math.min(100, Math.max(0, toSafeNumber(matchedSlab.rate_pct, 0))) : 0;
    const slabBase = matchedSlab ? toSafeNumber(matchedSlab.base_amount, 0) : 0;
    const unitPrice = roundMoney(slabBase > 0 ? slabBase : RATE_PER_MONTH);
    const baseTotal = roundMoney(qty * unitPrice);
    const discountTotal = roundMoney((baseTotal * discountPct) / 100);
    const totals = finalizePricingTotals(Math.max(0, baseTotal - discountTotal), pricing, useCouponWallet, walletBalance);
    return { quantity: qty, unitPrice, discountPct, baseTotal, discountTotal, ...totals };
}

function calculateSingleIdWithRules(pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const singleRule = pricing.singleRule || null;
    const ruleBase = singleRule ? toSafeNumber(singleRule.base_amount, 0) : 0;
    const unitPrice = roundMoney(ruleBase > 0 ? ruleBase : DEFAULT_SINGLE_ID_PRICE);
    const discountPct = singleRule ? Math.min(100, Math.max(0, toSafeNumber(singleRule.rate_pct, 0))) : 0;
    const baseTotal = roundMoney(unitPrice);
    const discountTotal = roundMoney((baseTotal * discountPct) / 100);
    const totals = finalizePricingTotals(Math.max(0, baseTotal - discountTotal), pricing, useCouponWallet, walletBalance);
    return { quantity: 1, unitPrice, discountPct, baseTotal, discountTotal, ...totals };
}

function extractDeleteIds(body, payload) {
    const raw = (Array.isArray(body?.ids) && body.ids) || (Array.isArray(payload?.ids) && payload.ids) || (body?.id !== undefined && body?.id !== null ? [body.id] : null) || (payload?.id !== undefined && payload?.id !== null ? [payload.id] : null) || [];
    return raw.map((v) => (typeof v === 'object' && v !== null ? (v.id ?? v.row_id ?? v.entry_id) : v)).map((v) => toPositiveInt(v)).filter((v) => v !== null);
}

async function approveSingleLicenseRequest(payload = {}, scopedCompanyId = null, isSuperAdmin = false) {
    const requestId = toPositiveInt(payload.request_id);
    const compUserId = String(payload.composite_user_id || '').trim();
    const decision = String(payload.decision || 'Approved').trim() === 'Rejected' ? 'Rejected' : 'Approved';
    let query = supabaseServer.from('accounts_master').select('*');
    if (requestId) query = query.eq('id', requestId);
    else if (compUserId) query = query.eq('composite_user_id', compUserId);
    else throw new Error('request_id অথবা composite_user_id প্রয়োজন।');
    const { data: targetAcc, error: fetchErr } = await query.single();
    if (fetchErr || !targetAcc) throw new Error('পেন্ডিং লাইসেন্স অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    if (!isSuperAdmin && scopedCompanyId && String(targetAcc.company_id || '').trim() !== String(scopedCompanyId).trim()) throw new Error('Forbidden: Target account belongs to another company.');
    if (decision === 'Rejected') {
        const { data: rejectedRow, error: rejErr } = await supabaseServer.from('accounts_master').update({ status: 'Rejected' }).eq('id', targetAcc.id).select().single();
        if (rejErr) throw rejErr;
        return rejectedRow;
    }
    const now = new Date();
    const defaultDays = Number(targetAcc.validity_days) > 0 ? Number(targetAcc.validity_days) : 30;
    const baseTime = targetAcc.activated_at ? new Date(targetAcc.activated_at).getTime() : now.getTime();
    const startMs = Number.isNaN(baseTime) ? now.getTime() : Math.max(baseTime, now.getTime());
    const expiresAtIso = new Date(startMs + defaultDays * 24 * 60 * 60 * 1000).toISOString();
    const { data: approvedRow, error: updErr } = await supabaseServer.from('accounts_master').update({
        status: 'Active',
        activated_at: targetAcc.activated_at || now.toISOString(),
        validity_days: defaultDays,
        validity_expires_at: expiresAtIso,
        validity_approval_status: 'Approved'
    }).eq('id', targetAcc.id).select().single();
    if (updErr) throw updErr;
    return approvedRow;
}

async function applyValidityExtensionDirect(requestId, scopedCompanyId = null, isSuperAdmin = false) {
    const validRequestId = toPositiveInt(requestId);
    if (!validRequestId) throw new Error('Invalid validity extension request ID.');
    const { data: reqItem, error: rErr } = await supabaseServer.from('validity_extension_requests').select('*').eq('id', validRequestId).single();
    if (rErr || !reqItem) throw new Error('Validity extension request খুঁজে পাওয়া যায়নি।');
    if (!isSuperAdmin && scopedCompanyId && String(reqItem.company_id || '').trim() !== String(scopedCompanyId).trim()) throw new Error('Forbidden: Validity request belongs to another company.');
    let accQuery = supabaseServer.from('accounts_master').select('*');
    if (reqItem.account_id) accQuery = accQuery.eq('id', reqItem.account_id);
    else accQuery = accQuery.eq('composite_user_id', reqItem.composite_user_id);
    const { data: accItem, error: aErr } = await accQuery.single();
    if (aErr || !accItem) throw new Error('Target account খুঁজে পাওয়া যায়নি।');
    const addedDays = Math.max(1, Number(reqItem.days_requested || 30));
    const nowMs = Date.now();
    const curExpMs = accItem.validity_expires_at ? new Date(accItem.validity_expires_at).getTime() : 0;
    const baseMs = Math.max(nowMs, Number.isNaN(curExpMs) ? 0 : curExpMs);
    const nextExpIso = new Date(baseMs + addedDays * 24 * 60 * 60 * 1000).toISOString();
    await supabaseServer.from('accounts_master').update({
        status: 'Active',
        activated_at: accItem.activated_at || new Date(nowMs).toISOString(),
        validity_days: Number(accItem.validity_days || 30) + addedDays,
        validity_expires_at: nextExpIso,
        pending_validity_days: Math.max(0, Number(accItem.pending_validity_days || 0) - addedDays),
        validity_approval_status: 'Approved'
    }).eq('id', accItem.id);
    const { data: updatedReq, error: uErr } = await supabaseServer.from('validity_extension_requests').update({ status: 'Approved' }).eq('id', validRequestId).select().single();
    if (uErr) throw uErr;
    return updatedReq;
}

async function getAuthorizedAccount(req, parsedBody, payload, allowExpired = false) {
    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearerToken) return { error: 'Unauthorized: Bearer authorization header required.' };
    const session = verifySessionToken(bearerToken);
    if (!session) return { error: 'Unauthorized: Invalid or expired session token.' };
    if (session?.role === 'SuperAdmin') {
        return {
            account: {
                composite_user_id: session.composite_user_id || 'super_admin',
                user_id: session.user_id || 'super_admin',
                company_id: session.company_id || parsedBody?.company_id || payload?.company_id || '101',
                role: 'SuperAdmin',
                status: 'Active'
            },
            isExpired: false,
            awaitingApproval: false
        };
    }
    const targetId = session.composite_user_id;
    if (!targetId) return { error: 'Unauthorized: Missing user context.' };
    const { data: account, error } = await supabaseServer.from('accounts_master').select('*').eq('composite_user_id', targetId).single();
    if (error || !account) return { error: 'Account not found.' };
    if (account.status === 'Pending') return { error: 'Account is pending approval.' };
    if (account.session_revoked_at) {
        const revokedMs = new Date(account.session_revoked_at).getTime();
        const issuedMs = Number(session?.iat || 0);
        if (!Number.isNaN(revokedMs) && (!issuedMs || issuedMs < revokedMs)) return { error: 'Session revoked. Please sign in again.' };
    }
    if (session?.token_version && Number(account.token_version || 1) !== Number(session.token_version)) return { error: 'Session expired due to version update. Please sign in again.' };
    const meta = getValidityStateMeta(account);
    if (meta.isExpired && !allowExpired) {
        return {
            error: meta.awaitingApproval ? 'Wait for Admin Approval — আপনার ভ্যালিডিটি অ্যাডমিন অনুমোদনের অপেক্ষায় আছে।' : 'Validity expired. Please extend validity.',
            expired: true,
            open_extend_validity_modal: meta.openExtendValidityModal,
            open_validity_modal: meta.openValidityModal,
            modal_type: meta.modalType,
            modal_action: meta.modalAction,
            awaiting_approval: meta.awaitingApproval,
            pending_validity_days: meta.pendingDays,
            validity_approval_status: meta.approvalStatus,
            account
        };
    }
    return { account, meta, isExpired: meta.isExpired, awaitingApproval: meta.awaitingApproval };
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        res.setHeader('Allow', ['POST']);
        return res.status(405).json({ success: false, message: `Method ${req.method} Not Allowed` });
    }
    if (!supabaseUrl || !supabaseServiceKey || !SESSION_SECRET || SESSION_SECRET.length < 32) {
        return res.status(500).json({ success: false, message: 'Server security configuration error.' });
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { action, company_id = '101', payload = {} } = body;
        const srcPayload = (payload && Object.keys(payload).length > 0) ? payload : body;

        const publicActions = [
            'auth_login',
            'authenticate_user',
            'register_new_license',
            'preview_single_license',
            'recover_password',
            'get_payment_accounts'
        ];
        const validityAllowedActions = [
            'open_extend_validity_modal',
            'get_extend_validity_cart',
            'preview_validity_cart',
            'buy_validity',
            'submit_payment_sms'
        ];

        const orderKind = normalizeOrderKind(srcPayload);
        const isPublicSingleSms = action === 'submit_payment_sms' && orderKind === 'single';

        let authCtx = null;
        if (!publicActions.includes(action) && !isPublicSingleSms) {
            authCtx = await getAuthorizedAccount(req, body, srcPayload, validityAllowedActions.includes(action));
            if (authCtx.error) {
                return res.status(401).json({
                    success: false,
                    message: authCtx.message || authCtx.error,
                    expired: Boolean(authCtx.expired),
                    open_extend_validity_modal: Boolean(authCtx.open_extend_validity_modal),
                    open_validity_modal: Boolean(authCtx.open_validity_modal),
                    modal_type: authCtx.modal_type || 'none',
                    modal_action: authCtx.modal_action || 'NONE',
                    awaiting_approval: Boolean(authCtx.awaiting_approval),
                    pending_validity_days: Number(authCtx.pending_validity_days || 0),
                    validity_approval_status: authCtx.validity_approval_status || 'NONE'
                });
            }
        }

        const actor = authCtx?.account;
        const compUserId = actor?.composite_user_id;

        if (publicActions.includes(action) || isPublicSingleSms) {
            const ip = getClientIp(req);
            const maxReq = action === 'preview_single_license' || action === 'get_payment_accounts' ? 30 : 15;
            const isAdminSyncBypass = Boolean(srcPayload?.admin_sync) && isAdminRole(actor?.role) && req.headers?.['x-sigma-admin-sync'] === '1';
            const rl = await checkRateLimit(`${action}:${ip}`, maxReq, 60 * 1000, isAdminSyncBypass);
            if (!rl.allowed) {
                return res.status(429).json({ success: false, message: `অতিরিক্ত রিকোয়েস্ট পাঠানো হয়েছে। ${rl.retryAfterSec} সেকেন্ড পর আবার চেষ্টা করুন।` });
            }
        }

        switch (action) {
            case 'get_payment_accounts': {
                const cid = String(srcPayload.company_id || company_id || '101').trim() || '101';
                const channel = String(srcPayload.channel || '').trim().toLowerCase();
                let q = supabaseServer.from('payment_accounts').select('*').eq('company_id', cid);
                if (channel) q = q.ilike('channel_type', channel);
                const { data, error } = await q;
                if (error) {
                    return res.status(200).json({ success: true, accounts: [{ channel_type: channel || 'nagad', account_number: '01818589423', account_name: 'Sigma PhD', account_type: 'personal', is_active: true }] });
                }
                return res.status(200).json({ success: true, accounts: data || [] });
            }

            case 'submit_payment_sms': {
                const cid = resolveCompanyScope(actor, srcPayload.company_id, company_id);
                const kind = normalizeOrderKind(srcPayload);
                const targetCompUserId = actor ? actor.composite_user_id : null;
                if (!kind) return res.status(400).json({ ok: false, success: false, message: 'সঠিক order_type / request_type / context_type আবশ্যক।' });

                const serverPrice = await resolveServerExpectedAmount({
                    companyId: cid,
                    payload: { ...srcPayload, order_type: kind },
                    walletBalance: Number(actor?.wallet_balance || 0)
                });
                if (!serverPrice.ok) return res.status(400).json({ ok: false, success: false, message: serverPrice.message });

                const expectedAmount = roundMoney(Number(serverPrice.amount ?? 0));
                if (!(expectedAmount > 0)) return res.status(400).json({ ok: false, success: false, message: 'সঠিক Net Payable অ্যামাউন্ট প্রয়োজন।' });

                const contextType = mapKindToContextType(kind);
                const payRes = await processMobileBankingFlow({
                    reqHeaders: req.headers || {},
                    srcPayload: { ...srcPayload, context_type: contextType },
                    expectedAmount,
                    companyId: cid,
                    compositeUserId: targetCompUserId
                });
                if (!payRes.ok) return res.status(400).json({ ok: false, success: false, message: payRes.message });

                return res.status(200).json({
                    ok: true,
                    success: true,
                    payment_method: payRes.paymentMethod,
                    gateway_ref: payRes.gatewayRef,
                    trx_id: payRes.txnId,
                    context_type: contextType,
                    status: payRes.status,
                    auto_approved: payRes.autoApproved,
                    pricing_source: serverPrice.source,
                    atomic_consumed: payRes.atomicConsumed,
                    cross_check: payRes.crossCheck,
                    parsed: payRes.parsed,
                    message: payRes.status === 'verified' ? 'Mobile Banking SMS ক্রস-চেক ও অটো-ভেরিফাই সম্পন্ন হয়েছে।' : 'Mobile Banking SMS সংরক্ষিত হয়েছে — ম্যাচ হলে অটো-অ্যাপ্রুভ হবে।',
                    gateway: payRes.gatewayInfo
                });
            }

            case 'preview_lot_purchase': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const summary = calculateLotWithRules(srcPayload.quantity, pricing, Boolean(srcPayload.use_coupon_wallet), Number(actor.wallet_balance || 0));
                return res.status(200).json({ success: true, pricing_config: pricing, mobile_banking_modal_action: 'OPEN_MOBILE_BANKING_SMS_MODAL', summary: { ...summary, walletBalance: roundMoney(actor.wallet_balance || 0), payment_method: 'Payment by Mobile Banking' } });
            }

            case 'buy_lot': {
                const cid = actor.company_id || company_id;
                const idemKey = getIdempotencyKey(req, body, srcPayload);
                const idem = await acquireIdempotencyKey(idemKey, cid, compUserId, action);
                if (!idem.ok) return res.status(idem.status || 400).json({ success: false, message: idem.message });
                if (idem.duplicate) return res.status(409).json({ success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' });

                const qty = Math.min(2000, Math.max(1, parseInt(srcPayload.quantity, 10) || 1));
                const lotId = String(srcPayload.lot_id || '').trim();
                if (!lotId) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: 'Lot ID প্রয়োজন।' });
                }

                const pricing = await loadPricingRules(cid);
                const useWallet = Boolean(srcPayload.use_coupon_wallet);
                const currentWallet = Number(actor.wallet_balance || 0);
                const calc = calculateLotWithRules(qty, pricing, useWallet, currentWallet);
                if (useWallet && calc.walletDeducted > currentWallet) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।' });
                }

                const payRes = await processMobileBankingFlow({ reqHeaders: req.headers || {}, srcPayload: { ...srcPayload, context_type: 'BUY_LOT' }, expectedAmount: calc.payableAmount, companyId: cid, compositeUserId: compUserId });
                if (!payRes.ok) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: payRes.message });
                }

                let walletDeductedActual = 0;
                let nextWalletBal = roundMoney(currentWallet);
                try {
                    if (useWallet && calc.walletDeducted > 0) {
                        const { data: dedRes, error: wErr } = await supabaseServer.rpc('deduct_wallet_balance_atomic', { p_account_id: actor.id, p_deduct_amount: calc.walletDeducted });
                        if (wErr) throw wErr;
                        const dedObj = Array.isArray(dedRes) ? dedRes[0] : dedRes;
                        if (!dedObj?.ok) throw new Error(dedObj?.message || 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।');
                        walletDeductedActual = calc.walletDeducted;
                        nextWalletBal = roundMoney(dedObj.wallet_balance ?? Math.max(0, currentWallet - calc.walletDeducted));
                    }

                    const plainCredentials = [];
                    const rows = Array.from({ length: qty }, (_, i) => {
                        const generatedUserId = `sub_${lotId.toLowerCase().replace(/[^a-z0-9]/g, '')}_${String(i + 1).padStart(2, '0')}`;
                        const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
                        const uniquePassword = generateStrongPassword8(8);
                        plainCredentials.push({ user_id: generatedUserId, user_name: generatedUserName, password: uniquePassword });
                        return {
                            company_id: cid,
                            user_id: generatedUserId,
                            user_name: generatedUserName,
                            password: hashPassword(uniquePassword),
                            coupon_code: computeFixedCouponCode(generatedUserId),
                            role: 'User',
                            status: 'Lot_Pending',
                            request_type: 'Lot',
                            lot_id: lotId,
                            owner_id: compUserId,
                            upline_id: compUserId,
                            wallet_balance: 0.0,
                            validity_days: 30,
                            pending_validity_days: 0,
                            validity_approval_status: 'NONE',
                            token_version: 1
                        };
                    });

                    const { data: insertedRows, error } = await supabaseServer.from('accounts_master').insert(rows).select('id, company_id, user_id, user_name, coupon_code, role, status, request_type, lot_id, owner_id, upline_id, wallet_balance, validity_days');
                    if (error) throw error;

                    await supabaseServer.from('payment_transactions').upsert([{
                        gateway_ref: normalizeTxnId(payRes.txnId || payRes.gatewayRef),
                        company_id: String(cid),
                        composite_user_id: compUserId,
                        context_type: 'BUY_LOT',
                        amount: calc.payableAmount,
                        status: 'PENDING_APPROVAL'
                    }], { onConflict: 'gateway_ref' });

                    const finalSubAccounts = insertedRows || [];
                    const buyerMail = resolveVerifiedEmail(actor.buyer_email, srcPayload.buyer_email);
                    await safeSendEmail(sendNewLotEmail, { toEmail: buyerMail, lotId, subAccounts: plainCredentials.map((cred) => ({ ...cred, lot_id: lotId })) }, 'buy_lot');

                    return res.status(200).json({ success: true, gateway_success: true, payment_method: payRes.paymentMethod, message: `${payRes.paymentMethod} — Lot submitted for admin approval.`, summary: { ...calc, walletBalance: nextWalletBal, payment_method: payRes.paymentMethod }, gateway: payRes.gatewayInfo, created_count: finalSubAccounts.length, data: finalSubAccounts });
                } catch (txErr) {
                    if (walletDeductedActual > 0) await refundWalletAtomic(actor.id, walletDeductedActual);
                    await rollbackMobileBankingSideEffects({ companyId: cid, txnId: payRes.txnId, gatewayRef: payRes.gatewayRef, reason: `buy_lot_failed:${txErr?.message || txErr}` });
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, rolled_back: true, message: txErr?.message || 'Lot ক্রয় ব্যর্থ হয়েছে; পেমেন্ট ও ওয়ালেট রোলব্যাক করা হয়েছে।' });
                }
            }

            case 'preview_single_license': {
                const cid = String(company_id || '101');
                const pricing = await loadPricingRules(cid);
                const summary = calculateSingleIdWithRules(pricing, false, 0);
                return res.status(200).json({ success: true, pricing_config: pricing, mobile_banking_modal_action: 'OPEN_MOBILE_BANKING_SMS_MODAL', summary: { ...summary, payment_method: 'Payment by Mobile Banking' } });
            }

            case 'register_new_license': {
                const name = String(srcPayload.name || '').trim();
                const mobile = String(srcPayload.mobile || '').trim();
                const email = String(srcPayload.email || '').trim();
                if (!name || !isValidPhoneFormat(mobile) || (email && !isValidEmailFormat(email))) {
                    return res.status(400).json({ success: false, message: 'নাম, মোবাইল এবং ইমেইল সঠিকভাবে দিন।' });
                }

                const cid = resolveCompanyScope(actor, srcPayload.company_id, company_id);
                const idemKey = getIdempotencyKey(req, body, srcPayload);
                const idem = await acquireIdempotencyKey(idemKey, cid, `new_license:${normalizePhoneDigits(mobile)}`, action);
                if (!idem.ok) return res.status(idem.status || 400).json({ success: false, message: idem.message });
                if (idem.duplicate) return res.status(409).json({ success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' });

                const channel = String(srcPayload.mfs_channel || srcPayload.channel || 'nagad').trim().toLowerCase() || 'nagad';
                const contextType = channel === 'mfs' ? 'MFS_NEW_LICENSE' : 'NEW_LICENSE';
                const pricing = await loadPricingRules(cid);
                const summary = calculateSingleIdWithRules(pricing, false, 0);

                const payRes = await processMobileBankingFlow({ reqHeaders: req.headers || {}, srcPayload: { ...srcPayload, context_type: contextType }, expectedAmount: summary.payableAmount, companyId: cid, compositeUserId: null });
                if (!payRes.ok) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: payRes.message });
                }

                const validityDays = 30;
                const generatedUserId = `user_${Date.now().toString().slice(-4)}_${crypto.randomInt(100, 999)}`;
                const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
                const requestedPw = String(srcPayload.password || srcPayload.initial_password || '').trim();
                const generatedPassword = isStrongPassword8(requestedPw) ? requestedPw : generateStrongPassword8(8);
                const gatewayRef = normalizeTxnId(payRes.txnId || payRes.gatewayRef || `MFS_${Date.now()}`);

                try {
                    const { data: rpcData, error: rpcErr } = await supabaseServer.rpc('activate_new_license_direct', {
                        p_company_id: cid,
                        p_user_id: generatedUserId,
                        p_user_name: generatedUserName,
                        p_hashed_password: hashPassword(generatedPassword),
                        p_buyer_name: name,
                        p_buyer_mobile: mobile,
                        p_buyer_email: email || null,
                        p_gateway_ref: gatewayRef,
                        p_amount: summary.payableAmount,
                        p_validity_days: validityDays,
                        p_payment_method: channel
                    });
                    if (rpcErr) throw rpcErr;

                    const activated = Array.isArray(rpcData) ? rpcData[0] : rpcData;
                    const compUid = activated?.composite_user_id || `${cid}:${generatedUserId}`;

                    await supabaseServer.from('payment_transactions').upsert([{
                        gateway_ref: gatewayRef,
                        company_id: String(cid),
                        composite_user_id: compUid,
                        context_type: contextType,
                        amount: summary.payableAmount,
                        status: 'CONSUMED'
                    }], { onConflict: 'gateway_ref' });

                    await consumePaymentOnceIdempotent({ companyId: cid, txnId: gatewayRef, channel, amount: summary.payableAmount, compositeUserId: compUid, consumedBy: `direct_license:${activated?.account_id || generatedUserId}` });

                    const verifiedNewRecipient = resolveVerifiedEmail(email);
                    const emailSent = await safeSendEmail(sendNewLicenseEmail, { toEmail: verifiedNewRecipient, buyerName: name, userName: activated?.user_name || generatedUserName, password: generatedPassword }, 'register_new_license');

                    return res.status(200).json({
                        success: true,
                        gateway_success: true,
                        auto_activated: true,
                        email_sent: emailSent,
                        payment_method: payRes.paymentMethod,
                        context_type: contextType,
                        message: emailSent ? `${payRes.paymentMethod} — পেমেন্ট কনফার্ম হওয়ায় লাইসেন্স অ্যাক্টিভ হয়েছে এবং ইমেইলে আইডি-পাসওয়ার্ড পাঠানো হয়েছে।` : `${payRes.paymentMethod} — পেমেন্ট কনফার্ম হওয়ায় লাইসেন্স অ্যাক্টিভ হয়েছে।`,
                        data: activated,
                        processed_account: {
                            user_id: activated?.user_id || generatedUserId,
                            user_name: activated?.user_name || generatedUserName,
                            coupon_code: activated?.coupon_code || computeFixedCouponCode(generatedUserId, mobile),
                            status: activated?.status || 'Active',
                            validity_expires_at: activated?.validity_expires_at || null,
                            request_type: 'Single'
                        },
                        summary: { ...summary, payment_method: payRes.paymentMethod },
                        gateway: payRes.gatewayInfo
                    });
                } catch (txErr) {
                    await rollbackMobileBankingSideEffects({ companyId: cid, txnId: gatewayRef, gatewayRef, reason: `register_new_license_failed:${txErr?.message || txErr}` });
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, rolled_back: true, message: txErr?.message || 'নতুন লাইসেন্স অ্যাক্টিভেশন ব্যর্থ হয়েছে; পেমেন্ট রোলব্যাক করা হয়েছে।' });
                }
            }

            case 'preview_validity_cart': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const walletBalance = Number(actor.wallet_balance || 0);
                const summary = calculateValidityWithRules(srcPayload.items || [], pricing, Boolean(srcPayload.use_coupon_wallet), walletBalance);
                return res.status(200).json({ success: true, pricing_config: pricing, mobile_banking_modal_action: 'OPEN_MOBILE_BANKING_SMS_MODAL', summary: { ...summary, walletBalance: roundMoney(walletBalance), pendingDays: Number(actor.pending_validity_days || 0), approvalStatus: actor.validity_approval_status || 'NONE', payment_method: 'Payment by Mobile Banking' } });
            }

            case 'buy_validity': {
                const cid = actor.company_id || company_id;
                const idemKey = getIdempotencyKey(req, body, srcPayload);
                const idem = await acquireIdempotencyKey(idemKey, cid, compUserId, action);
                if (!idem.ok) return res.status(idem.status || 400).json({ success: false, message: idem.message });
                if (idem.duplicate) return res.status(409).json({ success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' });

                const pricing = await loadPricingRules(cid);
                const useWallet = Boolean(srcPayload.use_coupon_wallet);
                const walletBalance = Number(actor.wallet_balance || 0);
                const calc = calculateValidityWithRules(srcPayload.items || [], pricing, useWallet, walletBalance);
                if (calc.totalDays <= 0) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: 'কার্টে অন্তত একটি প্ল্যান যোগ করুন।' });
                }
                if (useWallet && calc.walletDeducted > walletBalance) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।' });
                }

                const payRes = await processMobileBankingFlow({ reqHeaders: req.headers || {}, srcPayload: { ...srcPayload, context_type: 'BUY_VALIDITY' }, expectedAmount: calc.payableAmount, companyId: cid, compositeUserId: compUserId });
                if (!payRes.ok) {
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, message: payRes.message });
                }

                let walletDeductedActual = 0;
                let nextWalletBal = roundMoney(walletBalance);
                const prevPendingDays = Number(actor.pending_validity_days || 0);
                const prevApprovalStatus = actor.validity_approval_status || 'NONE';

                try {
                    if (useWallet && calc.walletDeducted > 0) {
                        const { data: dedRes, error: wErr } = await supabaseServer.rpc('deduct_wallet_balance_atomic', { p_account_id: actor.id, p_deduct_amount: calc.walletDeducted });
                        if (wErr) throw wErr;
                        const dedObj = Array.isArray(dedRes) ? dedRes[0] : dedRes;
                        if (!dedObj?.ok) throw new Error(dedObj?.message || 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।');
                        walletDeductedActual = calc.walletDeducted;
                        nextWalletBal = roundMoney(dedObj.wallet_balance ?? Math.max(0, walletBalance - calc.walletDeducted));
                    }

                    const { data: reqRow, error: reqErr } = await supabaseServer.from('validity_extension_requests').insert({
                        account_id: actor.id,
                        company_id: Number(actor.company_id) || null,
                        user_id: actor.user_id ?? null,
                        composite_user_id: actor.composite_user_id ?? null,
                        days_requested: calc.totalDays,
                        base_total: calc.baseTotal,
                        discount_total: calc.discountTotal,
                        subtotal: calc.subtotal,
                        wallet_deducted: calc.walletDeducted,
                        payable_amount: calc.payableAmount,
                        use_coupon_wallet: useWallet,
                        trx_id: payRes.gatewayRef,
                        payment_method: payRes.paymentMethod,
                        status: 'Admin Approval'
                    }).select().single();
                    if (reqErr) throw reqErr;

                    const nextPendingDays = prevPendingDays + calc.totalDays;
                    const { error: accErr } = await supabaseServer.from('accounts_master').update({ pending_validity_days: nextPendingDays, validity_approval_status: 'Admin Approval' }).eq('id', actor.id);
                    if (accErr) throw accErr;

                    await supabaseServer.from('payment_transactions').upsert([{
                        gateway_ref: normalizeTxnId(payRes.txnId || payRes.gatewayRef),
                        company_id: String(cid),
                        composite_user_id: compUserId,
                        context_type: 'BUY_VALIDITY',
                        amount: calc.payableAmount,
                        status: 'PENDING_APPROVAL'
                    }], { onConflict: 'gateway_ref' });

                    return res.status(200).json({ success: true, gateway_success: true, payment_method: payRes.paymentMethod, request: reqRow, gateway: payRes.gatewayInfo, awaiting_validity_approval: true, open_validity_modal: true, modal_type: 'approval_wait', summary: { ...calc, walletBalance: nextWalletBal, pendingDays: nextPendingDays, approvalStatus: 'Admin Approval', payment_method: payRes.paymentMethod } });
                } catch (txErr) {
                    await supabaseServer.from('accounts_master').update({ pending_validity_days: prevPendingDays, validity_approval_status: prevApprovalStatus }).eq('id', actor.id);
                    if (walletDeductedActual > 0) await refundWalletAtomic(actor.id, walletDeductedActual);
                    await rollbackMobileBankingSideEffects({ companyId: cid, txnId: payRes.txnId, gatewayRef: payRes.gatewayRef, reason: `buy_validity_failed:${txErr?.message || txErr}` });
                    if (idemKey) await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', idemKey);
                    return res.status(400).json({ success: false, rolled_back: true, message: txErr?.message || 'Validity extension ব্যর্থ হয়েছে; পেমেন্ট ও ওয়ালেট রোলব্যাক করা হয়েছে।' });
                }
            }

            default:
                return res.status(400).json({ success: false, message: 'Invalid action command.' });
        }
    } catch (error) {
        console.error('[PROXY ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Internal server error.' });
    }
}
