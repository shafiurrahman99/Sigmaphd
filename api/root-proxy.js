import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { verifyAndConsumeGatewayPayment } from './payment-gateway.js';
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
const ALLOWED_CHAT_CHANNELS = new Set(['Public_Forum', 'Support_Forum']);
const ALLOW_MEMORY_RATE_LIMIT_FALLBACK = String(process.env.ALLOW_MEMORY_RATE_LIMIT_FALLBACK || 'false').toLowerCase() === 'true';

const rateLimitStore = new Map();

function checkMemoryRateLimit(key, maxRequests = 15, windowMs = 60 * 1000) {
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

async function checkRateLimit(key, maxRequests = 15, windowMs = 60 * 1000) {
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

    return { allowed: false, retryAfterSec: 15 };
}

function getClientIp(req) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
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
    if (!plain || !stored) return false;

    if (!stored.startsWith('scrypt:')) {
        return false;
    }

    const parts = stored.split(':');
    if (parts.length !== 3) return false;
    const [, salt, originalHex] = parts;
    if (!salt || !originalHex) return false;

    const derivedBuf = crypto.scryptSync(plain, salt, 64);
    const originalBuf = Buffer.from(originalHex, 'hex');
    if (derivedBuf.length !== originalBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, originalBuf);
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
    if (cleanPrimary && isValidEmailFormat(cleanPrimary)) {
        return cleanPrimary;
    }
    const cleanFallback = String(fallbackEmail || '').trim();
    if (cleanFallback && isValidEmailFormat(cleanFallback)) {
        return cleanFallback;
    }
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
    if (digits.startsWith('880') && digits.length > 10) {
        return digits.slice(3);
    }
    if (digits.startsWith('0') && digits.length === 11) {
        return digits.slice(1);
    }
    return digits;
}

function toSafeNumber(val, fallback = 0) {
    if (val === null || val === undefined || String(val).trim() === '') return fallback;
    const num = Number(String(val).replace(/,/g, ''));
    return Number.isFinite(num) ? num : fallback;
}

function toPositiveInt(val) {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function roundMoney(val) {
    return Number(toSafeNumber(val, 0).toFixed(2));
}

function normalizePositiveAmount(val) {
    if (val === null || val === undefined || String(val).trim() === '') return null;
    const num = Number(String(val).replace(/,/g, ''));
    if (!Number.isFinite(num) || num <= 0) return null;
    return Number(num.toFixed(2));
}

function normalizeSmsMobile(raw) {
    if (!raw) return '';
    let s = String(raw).trim();
    if (s.includes('*')) return s.replace(/\s+/g, '').toUpperCase();
    s = s.replace(/[^\d+]/g, '');
    if (s.startsWith('+880')) s = '0' + s.slice(4);
    else if (s.startsWith('880')) s = '0' + s.slice(3);
    return s;
}

const DEFAULT_SMS_RECEIVERS = {
    bkash: normalizeSmsMobile(process.env.RECEIVER_BKASH || '01818589423'),
    nagad: normalizeSmsMobile(process.env.RECEIVER_NAGAD || '01818589423'),
    rocket: normalizeSmsMobile(process.env.RECEIVER_ROCKET || '01818589423')
};

async function resolveReceiverAccount(channel = 'bkash', explicitReceiver = '') {
    const direct = normalizeSmsMobile(explicitReceiver);
    if (direct) return direct;

    const ch = String(channel || 'bkash').trim().toLowerCase();
    try {
        const { data, error } = await supabaseServer
            .from('payment_accounts')
            .select('account_number, channel_type, is_active, is_default, priority')
            .eq('is_active', true)
            .ilike('channel_type', ch)
            .order('is_default', { ascending: false })
            .order('priority', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (!error && data?.account_number) {
            const normalized = normalizeSmsMobile(data.account_number);
            if (normalized) return normalized;
        }
    } catch (_) {
        // Fallback below
    }

    return DEFAULT_SMS_RECEIVERS[ch] || '01818589423';
}

function detectSmsChannel(senderId = '', text = '') {
    const combined = `${senderId || ''} ${text || ''}`.toLowerCase();
    if (combined.includes('nagad') || combined.includes('uddokta')) return 'nagad';
    if (
        combined.includes('rocket') ||
        combined.includes('nexuspay') ||
        combined.includes('16216') ||
        combined.includes('a/c:')
    ) {
        return 'rocket';
    }
    if (combined.includes('bkash') || combined.includes('bka.sh')) return 'bkash';
    return 'bkash';
}

function extractSmsDateAndTime(text = '') {
    const dateMatch = String(text || '').match(/\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/);
    const timeMatch = String(text || '').match(
        /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\s*(AM|PM))?\b/i
    );
    return {
        date: dateMatch ? dateMatch[1].trim() : null,
        time: timeMatch ? timeMatch[0].trim() : null
    };
}

function toSmsPgDate(rawDate) {
    if (!rawDate) return null;
    const s = String(rawDate).trim();
    if (!s || s.toUpperCase() === 'N/A') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

    const dmyMatch = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
    if (dmyMatch) {
        const day = dmyMatch[1].padStart(2, '0');
        const month = dmyMatch[2].padStart(2, '0');
        let year = dmyMatch[3];
        if (year.length === 2) year = Number(year) >= 70 ? `19${year}` : `20${year}`;
        return `${year}-${month}-${day}`;
    }

    const ymdSlashMatch = s.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/);
    if (ymdSlashMatch) {
        const year = ymdSlashMatch[1];
        const month = ymdSlashMatch[2].padStart(2, '0');
        const day = ymdSlashMatch[3].padStart(2, '0');
        return `${year}-${month}-${day}`;
    }
    return s;
}

function cleanSmsTimeValue(rawTime) {
    if (!rawTime) return null;
    const s = String(rawTime).trim();
    if (!s || s.toUpperCase() === 'N/A') return null;
    return s;
}

function parseSenderSmsText(message = '', fallbackSender = '') {
    const clean = String(message || '').replace(/\s+/g, ' ').trim();
    if (!clean) return {};

    const amtMatch = clean.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const amount = amtMatch ? normalizePositiveAmount(amtMatch[1]) : null;

    const trxMatch = clean.match(
        /\b(?:TxnId|TxnID|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,25})\b/i
    );
    const trx_id = trxMatch ? trxMatch[1].trim().toUpperCase() : null;

    const fromMatch = clean.match(
        /\b(?:from|uddokta|a\/c)\s*[:\-]?\s*(?:A\/C\s*[:\-]?\s*)?['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i
    );
    const sender_account =
        normalizeSmsMobile((fromMatch && fromMatch[1]) || fallbackSender || '') || null;

    const { date, time } = extractSmsDateAndTime(clean);
    return { trx_id, amount, sender_account, date, time };
}

async function bindCompositeUserIdToPaymentRecords({
    gatewayRef,
    companyId,
    compositeUserId,
    amount = null,
    contextType = 'NEW_LICENSE'
}) {
    const cleanRef = String(gatewayRef || '').trim().toUpperCase();
    const cleanCompId = String(compositeUserId || '').trim();
    const cleanCompanyId = String(companyId || '101').trim() || '101';

    if (!cleanRef || !cleanCompId) return;

    try {
        await supabaseServer
            .from('payment_verifications')
            .update({ composite_user_id: cleanCompId })
            .eq('trx_id', cleanRef);
    } catch (err) {
        console.warn('[PAYMENT VERIFICATIONS BIND WARNING]:', err?.message || err);
    }

    try {
        const { data: existingTx } = await supabaseServer
            .from('payment_transactions')
            .select('id, gateway_ref, company_id, composite_user_id, context_type, amount, status')
            .eq('gateway_ref', cleanRef)
            .maybeSingle();

        if (existingTx) {
            const txUpdate = {
                composite_user_id: existingTx.composite_user_id || cleanCompId,
                company_id: existingTx.company_id || cleanCompanyId,
                context_type:
                    existingTx.context_type && existingTx.context_type !== 'GENERAL'
                        ? existingTx.context_type
                        : contextType,
                status: 'CONSUMED'
            };
            if ((existingTx.amount === null || existingTx.amount === undefined) && amount !== null) {
                txUpdate.amount = amount;
            }

            await supabaseServer
                .from('payment_transactions')
                .update(txUpdate)
                .eq('id', existingTx.id);
        } else {
            await supabaseServer
                .from('payment_transactions')
                .insert([{
                    gateway_ref: cleanRef,
                    company_id: cleanCompanyId,
                    composite_user_id: cleanCompId,
                    context_type: contextType,
                    amount: amount ?? 0,
                    status: 'CONSUMED'
                }]);
        }
    } catch (err) {
        console.warn('[PAYMENT TRANSACTIONS BIND WARNING]:', err?.message || err);
    }
}

async function processPaymentSmsSubmission(srcPayload = {}, fallbackCompanyId = '101', actor = null) {
    const rawMessage = srcPayload.message || srcPayload.sms || srcPayload.text || '';
    const fallbackSender =
        srcPayload.sender_account || srcPayload.senderAccount || srcPayload.dbFields?.sender_account || '';

    const parsed = parseSenderSmsText(rawMessage, fallbackSender);

    const trx_id = String(
        srcPayload.trx_id || srcPayload.trxId || srcPayload.gateway_ref || srcPayload.dbFields?.trx_id || parsed.trx_id || ''
    )
        .trim()
        .toUpperCase();

    if (!trx_id || trx_id.length > 120) {
        return {
            httpStatus: 400,
            body: {
                ok: false,
                success: false,
                verified: false,
                ready_for_new_id_creation: false,
                reason: 'MISSING_OR_INVALID_GATEWAY_REF',
                error: 'Transaction ID (trx_id) is required',
                message: 'Transaction ID (trx_id) আবশ্যক।'
            }
        };
    }

    const payment_method = String(
        srcPayload.payment_method ||
            srcPayload.sender ||
            detectSmsChannel(srcPayload.sender || srcPayload.payment_method || '', rawMessage) ||
            'bkash'
    )
        .trim()
        .toLowerCase();

    const sender_account =
        normalizeSmsMobile(fallbackSender || parsed.sender_account || '') || null;

    const receiver_account = await resolveReceiverAccount(
        payment_method,
        srcPayload.receiver_account || srcPayload.receiverAccount || srcPayload.dbFields?.receiver_account || ''
    );

    const rawAmount =
        srcPayload.amount !== undefined && srcPayload.amount !== null && srcPayload.amount !== ''
            ? srcPayload.amount
            : parsed.amount;
    const amount = normalizePositiveAmount(rawAmount);

    const sending_date = toSmsPgDate(
        srcPayload.sending_date || srcPayload.payment_date || srcPayload.date || parsed.date || null
    );
    const sending_time = cleanSmsTimeValue(
        srcPayload.sending_time || srcPayload.payment_time || srcPayload.time || parsed.time || null
    );

    const isNewIdFlow = Boolean(
        srcPayload.is_new_id ||
            srcPayload.new_id_flow ||
            String(srcPayload.flow_type || '').trim().toUpperCase() === 'BUY_NEW_ID' ||
            String(srcPayload.context_type || srcPayload.contextType || '').trim().toUpperCase() === 'NEW_LICENSE'
    );

    const companyId = String(
        srcPayload.company_id || srcPayload.companyId || actor?.company_id || fallbackCompanyId || '101'
    ).trim() || '101';

    const compositeUserId = isNewIdFlow
        ? null
        : (srcPayload.composite_user_id || srcPayload.compositeUserId || actor?.composite_user_id || null);

    const contextType = isNewIdFlow
        ? 'NEW_LICENSE'
        : (String(srcPayload.context_type || srcPayload.contextType || 'GENERAL').trim() || 'GENERAL');

    const newRowPayload = {
        payment_method,
        trx_id,
        sender_account,
        receiver_account,
        amount,
        sending_date,
        sending_time,
        sender_submitted: true,
        receiver_submitted: false,
        status: 'wait_for_admin_approval',
        composite_user_id: compositeUserId
    };

    const { data: existingRows, error: selErr } = await supabaseServer
        .from('payment_verifications')
        .select('*')
        .eq('trx_id', trx_id)
        .order('id', { ascending: false })
        .limit(5);

    if (selErr) throw selErr;

    const rowsList = Array.isArray(existingRows) ? existingRows : [];
    const finalAmount = amount !== null
        ? amount
        : normalizePositiveAmount(rowsList.find((r) => r.amount != null)?.amount);

    const matchingReceiverRow = rowsList.find((r) => {
        if (!Boolean(r.receiver_submitted)) return false;
        if (String(r.status || '').trim().toLowerCase() === 'verified') return false;
        const amtOk =
            r.amount === null ||
            r.amount === undefined ||
            finalAmount === null ||
            Math.abs(Number(r.amount) - Number(finalAmount)) <= 0.01;
        const chOk =
            !r.payment_method ||
            !payment_method ||
            String(r.payment_method).toLowerCase() === payment_method;
        return amtOk && chOk;
    });

    if (!matchingReceiverRow) {
        const { data: inserted, error: insErr } = await supabaseServer
            .from('payment_verifications')
            .insert([newRowPayload])
            .select()
            .single();
        if (insErr) throw insErr;

        return {
            httpStatus: 200,
            body: {
                ok: true,
                success: false,
                verified: false,
                ready_for_new_id_creation: false,
                matched: false,
                insertedNewRow: true,
                is_new_id: isNewIdFlow,
                trx_id,
                gateway_ref: trx_id,
                status: 'wait_for_admin_approval',
                notice: 'Wait for Admin Approval',
                message: 'Wait for Admin Approval',
                id: inserted?.id ?? null
            }
        };
    }

    const row = matchingReceiverRow;

    const { data: existingTx } = await supabaseServer
        .from('payment_transactions')
        .select('id, gateway_ref, status')
        .eq('gateway_ref', trx_id)
        .maybeSingle();

    if (existingTx) {
        return {
            httpStatus: 200,
            body: {
                ok: false,
                success: false,
                verified: false,
                ready_for_new_id_creation: false,
                matched: true,
                reason: 'DUPLICATE_REF',
                trx_id,
                gateway_ref: trx_id,
                status: 'DUPLICATE_REF',
                error: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।',
                message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।'
            }
        };
    }

    const resolvedCompForTx = compositeUserId || row.composite_user_id || null;

    const { error: txErr } = await supabaseServer
        .from('payment_transactions')
        .insert([{
            gateway_ref: trx_id,
            company_id: companyId,
            composite_user_id: resolvedCompForTx,
            context_type: contextType,
            amount: finalAmount ?? 0,
            status: 'CONSUMED'
        }]);

    if (txErr) {
        if (String(txErr.code) === '23505') {
            return {
                httpStatus: 200,
                body: {
                    ok: false,
                    success: false,
                    verified: false,
                    ready_for_new_id_creation: false,
                    matched: true,
                    reason: 'DUPLICATE_REF',
                    trx_id,
                    gateway_ref: trx_id,
                    status: 'DUPLICATE_REF',
                    error: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।',
                    message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।'
                }
            };
        }
        return {
            httpStatus: 500,
            body: {
                ok: false,
                success: false,
                verified: false,
                ready_for_new_id_creation: false,
                reason: 'TX_LOG_ERROR',
                trx_id,
                gateway_ref: trx_id,
                error: txErr.message || 'পেমেন্ট ট্রানজেকশন লগ সংরক্ষণ করা যায়নি।',
                message: 'পেমেন্ট ট্রানজেকশন লগ সংরক্ষণ করা যায়নি।'
            }
        };
    }

    const { data: updated, error: updErr } = await supabaseServer
        .from('payment_verifications')
        .update({
            sender_account: sender_account ?? row.sender_account,
            receiver_account: row.receiver_account || receiver_account,
            amount: finalAmount ?? row.amount,
            sending_date: sending_date ?? row.sending_date,
            sending_time: sending_time ?? row.sending_time,
            sender_submitted: true,
            status: 'verified',
            verified_at: row.verified_at || new Date().toISOString(),
            composite_user_id: resolvedCompForTx
        })
        .eq('id', row.id)
        .select()
        .single();

    if (updErr) throw updErr;

    const channelLabel = payment_method.charAt(0).toUpperCase() + payment_method.slice(1);
    const txHash = crypto.createHash('sha256').update(trx_id).digest('hex').slice(0, 12);

    return {
        httpStatus: 200,
        body: {
            ok: true,
            success: true,
            verified: true,
            ready_for_new_id_creation: isNewIdFlow,
            matched: true,
            insertedNewRow: false,
            is_new_id: isNewIdFlow,
            trx_id,
            gateway_ref: trx_id,
            payment_method: channelLabel,
            amount: finalAmount,
            tx_hash: txHash,
            status: 'VERIFIED_AND_CONSUMED',
            verification_status: 'verified',
            notice: 'Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।',
            message: 'Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।',
            id: updated?.id ?? row.id
        }
    };
}

async function verifyPaymentForNextStep({
    gatewayRef,
    expectedAmount,
    currency = 'BDT',
    companyId = '101',
    compositeUserId = null,
    contextType = 'GENERAL'
}) {
    const cleanRef = String(gatewayRef || '').trim().toUpperCase();
    const normalizedExpected = normalizePositiveAmount(expectedAmount);
    const reqCtx = String(contextType || 'GENERAL').trim().toUpperCase() || 'GENERAL';
    const cid = String(companyId || '101').trim() || '101';
    const compId = compositeUserId ? String(compositeUserId).trim() : null;

    if (cleanRef && normalizedExpected !== null) {
        try {
            const { data: rpcData, error: rpcErr } = await supabaseServer.rpc('consume_payment_reference_atomic', {
                p_gateway_ref: cleanRef,
                p_expected_amount: normalizedExpected,
                p_company_id: cid,
                p_composite_user_id: compId,
                p_context_type: reqCtx
            });

            const rpcRow = Array.isArray(rpcData) ? rpcData[0] : rpcData;
            if (!rpcErr && rpcRow) {
                if (rpcRow.ok) {
                    return {
                        verified: true,
                        gateway_code: 'SMS_ATOMIC_CHECK',
                        merchant_id: DEFAULT_SMS_RECEIVERS.bkash || '01818589423',
                        payment_method: 'Mobile Banking (SMS Verified)',
                        gateway_ref: rpcRow.out_gateway_ref || cleanRef,
                        amount: normalizePositiveAmount(rpcRow.out_amount) ?? normalizedExpected,
                        currency: String(currency || 'BDT').toUpperCase(),
                        context_type: rpcRow.out_context_type || reqCtx,
                        composite_user_id: rpcRow.out_composite_user_id || compId,
                        status: 'VERIFIED_AND_CONSUMED'
                    };
                }

                if (['CONTEXT_MISMATCH', 'USER_MISMATCH', 'AMOUNT_MISMATCH'].includes(String(rpcRow.code || ''))) {
                    return {
                        verified: false,
                        code: rpcRow.code,
                        message: rpcRow.message || 'পেমেন্ট তথ্য যাচাই করা যায়নি।'
                    };
                }
            }
        } catch (err) {
            console.warn('[CONSUME PAYMENT RPC FALLBACK]:', err?.message || err);
        }
    }

    return verifyAndConsumeGatewayPayment({
        supabaseServer,
        gatewayRef: cleanRef || gatewayRef,
        expectedAmount: normalizedExpected ?? expectedAmount,
        currency,
        companyId: cid,
        compositeUserId: compId,
        contextType: reqCtx
    });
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
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

function isAdminRole(role) {
    return ['Admin', 'SuperAdmin'].includes(String(role || ''));
}

function assertAdminScope(actor, requestedCompanyId) {
    const role = String(actor?.role || '');
    if (!['Admin', 'SuperAdmin'].includes(role)) {
        return { ok: false, status: 403, message: 'Forbidden: Admin access required.' };
    }
    if (role !== 'SuperAdmin') {
        const actorCid = String(actor.company_id || '').trim();
        const reqCid = String(requestedCompanyId || '').trim();
        if (!actorCid) {
            return { ok: false, status: 403, message: 'Forbidden: Missing company scope.' };
        }
        if (reqCid && actorCid !== reqCid) {
            return { ok: false, status: 403, message: 'Forbidden: Company scope mismatch.' };
        }
    }
    return { ok: true };
}

function resolveCompanyScope(actor, requestedCompanyId, fallbackCompanyId = '101') {
    const actorCid = String(actor?.company_id || '').trim();
    const reqCid = String(requestedCompanyId || '').trim();
    const fbCid = String(fallbackCompanyId || '101').trim() || '101';

    if (actor?.role === 'SuperAdmin') {
        return reqCid || actorCid || fbCid;
    }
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
        const period = match
            ? `${match[1]}-${String(parseInt(match[2], 10)).padStart(2, '0')}`
            : 'Unknown';

        if (!buckets.has(period)) {
            buckets.set(period, {
                period,
                total_income: 0,
                total_expense: 0,
                total_invest: 0,
                net_surplus: 0
            });
        }
        return buckets.get(period);
    };

    for (const row of (Array.isArray(incomeExpenseRows) ? incomeExpenseRows : [])) {
        const type = normalizeIncomeExpenseType(row.income_expense_type || row.entry_type || 'income');
        const status = String(row.income_expense_status || row.status || 'Paid').trim().toLowerCase();
        const amt = toSafeNumber(row.income_expense_amount ?? row.amount ?? 0, 0);
        const b = getBucket(row.income_expense_date || row.entry_date || row.date);

        if (type === 'income') {
            b.total_income += amt;
        } else if (type === 'incomededuction') {
            b.total_income -= amt;
        } else if (type === 'expense' && status === 'paid') {
            if (row.id != null) seenExpenseIds.add(String(row.id));
            b.total_expense += amt;
        } else if (type === 'invest') {
            b.total_invest += amt;
        }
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

    return Array.from(buckets.values())
        .sort((a, b) => b.period.localeCompare(a.period))
        .map((b) => {
            const totalIncome = roundMoney(b.total_income);
            const totalExpense = roundMoney(b.total_expense);
            const totalInvest = roundMoney(b.total_invest);
            const netSurplus = roundMoney(totalIncome - totalExpense + totalInvest);
            return {
                period: b.period,
                total_income: totalIncome,
                total_expense: totalExpense,
                total_invest: totalInvest,
                net_surplus: netSurplus
            };
        });
}

async function fetchMonthlySummaryWithFallback(compositeUserId, incExpRows = [], marketExpRows = []) {
    const { data, error } = await supabaseServer.rpc('get_monthly_summary', {
        p_composite_user_id: compositeUserId
    });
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
        if (!Number.isNaN(baseTs) && days > 0) {
            return baseTs + days * 24 * 60 * 60 * 1000;
        }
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
    const { data, error } = await supabaseServer
        .from('pricing_rules')
        .select('*')
        .eq('company_id', cid)
        .order('target_value', { ascending: true });

    if (error || !Array.isArray(data)) {
        return {
            vatPct: 0,
            calcMode: 'AFTER_WALLET',
            validityRules: [],
            lotRules: [],
            singleRule: null
        };
    }

    const rows = data.filter((r) => isTruthyActive(r.is_active));
    const vatRow = rows.find((r) => String(r.rule_type || '').trim().toUpperCase() === 'VAT');
    const validityRules = rows
        .filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'VALIDITY')
        .map((r) => ({
            ...r,
            target_value: Math.max(0, toSafeNumber(r.target_value, 0)),
            rate_pct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))),
            base_amount: Math.max(0, toSafeNumber(r.base_amount, 0))
        }))
        .sort((a, b) => a.target_value - b.target_value);

    const lotRules = rows
        .filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'LOT')
        .map((r) => ({
            ...r,
            target_value: Math.max(0, toSafeNumber(r.target_value, 0)),
            rate_pct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))),
            base_amount: Math.max(0, toSafeNumber(r.base_amount, 0))
        }))
        .sort((a, b) => b.target_value - a.target_value);

    const rawSingleRule = rows.find((r) => String(r.rule_type || '').trim().toUpperCase() === 'SINGLE') || null;
    const singleRule = rawSingleRule
        ? {
            ...rawSingleRule,
            target_value: Math.max(0, toSafeNumber(rawSingleRule.target_value, 0)),
            rate_pct: Math.min(100, Math.max(0, toSafeNumber(rawSingleRule.rate_pct, 0))),
            base_amount: Math.max(0, toSafeNumber(rawSingleRule.base_amount, 0))
        }
        : null;

    return {
        vatPct: Math.min(100, Math.max(0, toSafeNumber(vatRow?.rate_pct, 0))),
        calcMode: 'AFTER_WALLET',
        validityRules,
        lotRules,
        singleRule
    };
}

function finalizePricingTotals(subtotalRaw, pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const subtotal = Math.max(0, roundMoney(subtotalRaw));
    const safeWallet = Math.max(0, toSafeNumber(walletBalance, 0));
    const walletDeducted = useCouponWallet ? roundMoney(Math.min(safeWallet, subtotal)) : 0;
    const afterWalletAmount = Math.max(0, roundMoney(subtotal - walletDeducted));
    const vatPct = Math.min(100, Math.max(0, toSafeNumber(pricing.vatPct, 0)));
    const vatAmount = roundMoney((afterWalletAmount * vatPct) / 100);
    const payableAmount = roundMoney(afterWalletAmount + vatAmount);

    return {
        subtotal,
        walletDeducted,
        afterWalletAmount,
        vatPct,
        vatAmount,
        payableAmount,
        calcMode: 'AFTER_WALLET'
    };
}

function calculateValidityWithRules(cartItems = [], pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const ruleMap = {};
    for (const r of (pricing.validityRules || [])) {
        const key = Math.max(0, toSafeNumber(r.target_value, 0));
        if (key > 0) {
            ruleMap[key] = {
                discountPct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))),
                baseAmount: Math.max(0, toSafeNumber(r.base_amount, 0)),
                label: String(r.label || '').trim()
            };
        }
    }

    let totalDays = 0;
    let baseTotal = 0;
    let discountTotal = 0;

    const items = (Array.isArray(cartItems) ? cartItems : []).map((item) => {
        const rawDays = parseInt(item?.days, 10);
        const months = Math.max(1, parseInt(item?.months, 10) || 1);
        const qty = Math.min(100, Math.max(1, parseInt(item?.qty, 10) || 1));
        const unitDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : months * 30;
        const days = unitDays * qty;

        const matchedRule = ruleMap[unitDays] || ruleMap[days] || ruleMap[months * 30] || null;
        const discountPct = matchedRule ? matchedRule.discountPct : 0;

        // Rule-specific base_amount overrides default monthly rate when configured (> 0)
        const unitBase = matchedRule && matchedRule.baseAmount > 0
            ? matchedRule.baseAmount
            : roundMoney((unitDays / 30) * RATE_PER_MONTH);

        const itemBase = roundMoney(unitBase * qty);
        const itemDiscount = roundMoney((itemBase * discountPct) / 100);
        const subtotal = Math.max(0, roundMoney(itemBase - itemDiscount));

        totalDays += days;
        baseTotal = roundMoney(baseTotal + itemBase);
        discountTotal = roundMoney(discountTotal + itemDiscount);

        return {
            months: Math.max(1, Math.round(unitDays / 30)),
            qty,
            days,
            label: matchedRule?.label || `${unitDays} Days`,
            unitPrice: unitBase,
            discountPct,
            baseAmount: itemBase,
            discountAmount: itemDiscount,
            subtotal
        };
    });

    const netBeforeWallet = Math.max(0, roundMoney(baseTotal - discountTotal));
    const totals = finalizePricingTotals(netBeforeWallet, pricing, useCouponWallet, walletBalance);

    return {
        items,
        totalDays,
        baseTotal,
        discountTotal,
        ...totals
    };
}

function calculateLotWithRules(quantity = 10, pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const parsedQty = parseInt(quantity, 10);
    const qty = Math.min(2000, Math.max(1, Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1));
    const sortedSlabs = [...(pricing.lotRules || [])]
        .sort((a, b) => toSafeNumber(b.target_value, 0) - toSafeNumber(a.target_value, 0));
    const matchedSlab = sortedSlabs.find((s) => qty >= toSafeNumber(s.target_value, 0)) || null;

    const discountPct = matchedSlab ? Math.min(100, Math.max(0, toSafeNumber(matchedSlab.rate_pct, 0))) : 0;
    const slabBase = matchedSlab ? toSafeNumber(matchedSlab.base_amount, 0) : 0;

    // If slab specifies base_amount > 0, treat it as slab total when target_value matches or per-unit if target_value > 1
    let unitPrice = roundMoney(RATE_PER_MONTH);
    let baseTotal = roundMoney(qty * unitPrice);

    if (matchedSlab && slabBase > 0) {
        const slabTarget = toSafeNumber(matchedSlab.target_value, 0);
        if (slabTarget > 1 && qty === slabTarget) {
            baseTotal = roundMoney(slabBase);
            unitPrice = roundMoney(baseTotal / qty);
        } else {
            unitPrice = roundMoney(slabBase);
            baseTotal = roundMoney(qty * unitPrice);
        }
    }

    const discountTotal = roundMoney((baseTotal * discountPct) / 100);
    const netBeforeWallet = Math.max(0, roundMoney(baseTotal - discountTotal));
    const totals = finalizePricingTotals(netBeforeWallet, pricing, useCouponWallet, walletBalance);

    return {
        quantity: qty,
        unitPrice,
        discountPct,
        baseTotal,
        discountTotal,
        ...totals
    };
}

function calculateSingleIdWithRules(pricing = {}, useCouponWallet = false, walletBalance = 0) {
    const singleRule = pricing.singleRule || null;
    const ruleBase = singleRule ? toSafeNumber(singleRule.base_amount, 0) : 0;
    const unitPrice = roundMoney(ruleBase > 0 ? ruleBase : DEFAULT_SINGLE_ID_PRICE);
    const discountPct = singleRule ? Math.min(100, Math.max(0, toSafeNumber(singleRule.rate_pct, 0))) : 0;

    const baseTotal = roundMoney(unitPrice);
    const discountTotal = roundMoney((baseTotal * discountPct) / 100);
    const netBeforeWallet = Math.max(0, roundMoney(baseTotal - discountTotal));
    const totals = finalizePricingTotals(netBeforeWallet, pricing, useCouponWallet, walletBalance);

    return {
        quantity: 1,
        unitPrice,
        discountPct,
        baseTotal,
        discountTotal,
        ...totals
    };
}

function extractDeleteIds(body, payload) {
    const raw =
        (Array.isArray(body?.ids) && body.ids) ||
        (Array.isArray(payload?.ids) && payload.ids) ||
        (body?.id !== undefined && body?.id !== null ? [body.id] : null) ||
        (payload?.id !== undefined && payload?.id !== null ? [payload.id] : null) ||
        [];

    return raw
        .map((v) => (typeof v === 'object' && v !== null ? (v.id ?? v.row_id ?? v.entry_id) : v))
        .map((v) => toPositiveInt(v))
        .filter((v) => v !== null);
}

async function approveSingleLicenseRequest(payload = {}, scopedCompanyId = null, isSuperAdmin = false) {
    const requestId = toPositiveInt(payload.request_id);
    const compUserId = String(payload.composite_user_id || '').trim();
    const decision = String(payload.decision || 'Approved').trim() === 'Rejected' ? 'Rejected' : 'Approved';

    let query = supabaseServer.from('accounts_master').select('*');
    if (requestId) {
        query = query.eq('id', requestId);
    } else if (compUserId) {
        query = query.eq('composite_user_id', compUserId);
    } else {
        throw new Error('request_id অথবা composite_user_id প্রয়োজন।');
    }

    const { data: targetAcc, error: fetchErr } = await query.single();
    if (fetchErr || !targetAcc) {
        throw new Error('পেন্ডিং লাইসেন্স অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    }

    if (!isSuperAdmin && scopedCompanyId && String(targetAcc.company_id || '').trim() !== String(scopedCompanyId).trim()) {
        throw new Error('Forbidden: Target account belongs to another company.');
    }

    if (decision === 'Rejected') {
        const { data: rejectedRow, error: rejErr } = await supabaseServer
            .from('accounts_master')
            .update({ status: 'Rejected' })
            .eq('id', targetAcc.id)
            .select()
            .single();
        if (rejErr) throw rejErr;
        return rejectedRow;
    }

    const now = new Date();
    const defaultDays = Number(targetAcc.validity_days) > 0 ? Number(targetAcc.validity_days) : 30;
    const baseTime = targetAcc.activated_at ? new Date(targetAcc.activated_at).getTime() : now.getTime();
    const startMs = Number.isNaN(baseTime) ? now.getTime() : Math.max(baseTime, now.getTime());
    const expiresAtIso = new Date(startMs + defaultDays * 24 * 60 * 60 * 1000).toISOString();

    const { data: approvedRow, error: updErr } = await supabaseServer
        .from('accounts_master')
        .update({
            status: 'Active',
            activated_at: targetAcc.activated_at || now.toISOString(),
            validity_days: defaultDays,
            validity_expires_at: expiresAtIso,
            validity_approval_status: 'Approved'
        })
        .eq('id', targetAcc.id)
        .select()
        .single();

    if (updErr) throw updErr;
    return approvedRow;
}

async function applyValidityExtensionDirect(requestId, scopedCompanyId = null, isSuperAdmin = false) {
    const validRequestId = toPositiveInt(requestId);
    if (!validRequestId) {
        throw new Error('Invalid validity extension request ID.');
    }

    const { data: reqItem, error: rErr } = await supabaseServer
        .from('validity_extension_requests')
        .select('*')
        .eq('id', validRequestId)
        .single();
    if (rErr || !reqItem) {
        throw new Error('Validity extension request খুঁজে পাওয়া যায়নি।');
    }

    if (!isSuperAdmin && scopedCompanyId && String(reqItem.company_id || '').trim() !== String(scopedCompanyId).trim()) {
        throw new Error('Forbidden: Validity request belongs to another company.');
    }

    let accQuery = supabaseServer.from('accounts_master').select('*');
    if (reqItem.account_id) {
        accQuery = accQuery.eq('id', reqItem.account_id);
    } else {
        accQuery = accQuery.eq('composite_user_id', reqItem.composite_user_id);
    }
    const { data: accItem, error: aErr } = await accQuery.single();
    if (aErr || !accItem) {
        throw new Error('Target account খুঁজে পাওয়া যায়নি।');
    }

    const addedDays = Math.max(1, Number(reqItem.days_requested || 30));
    const nowMs = Date.now();
    const curExpMs = accItem.validity_expires_at ? new Date(accItem.validity_expires_at).getTime() : 0;
    const baseMs = Math.max(nowMs, Number.isNaN(curExpMs) ? 0 : curExpMs);
    const nextExpIso = new Date(baseMs + addedDays * 24 * 60 * 60 * 1000).toISOString();

    await supabaseServer
        .from('accounts_master')
        .update({
            status: 'Active',
            activated_at: accItem.activated_at || new Date(nowMs).toISOString(),
            validity_days: Number(accItem.validity_days || 30) + addedDays,
            validity_expires_at: nextExpIso,
            pending_validity_days: Math.max(0, Number(accItem.pending_validity_days || 0) - addedDays),
            validity_approval_status: 'Approved'
        })
        .eq('id', accItem.id);

    const { data: updatedReq, error: uErr } = await supabaseServer
        .from('validity_extension_requests')
        .update({ status: 'Approved' })
        .eq('id', validRequestId)
        .select()
        .single();
    if (uErr) throw uErr;

    return updatedReq;
}

async function getAuthorizedAccount(req, parsedBody, payload, allowExpired = false) {
    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!bearerToken) {
        return { error: 'Unauthorized: Bearer authorization header required.' };
    }

    const session = verifySessionToken(bearerToken);
    if (!session) {
        return { error: 'Unauthorized: Invalid or expired session token.' };
    }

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

    const { data: account, error } = await supabaseServer
        .from('accounts_master')
        .select('*')
        .eq('composite_user_id', targetId)
        .single();

    if (error || !account) return { error: 'Account not found.' };
    if (account.status === 'Pending') return { error: 'Account is pending approval.' };

    if (account.session_revoked_at) {
        const revokedMs = new Date(account.session_revoked_at).getTime();
        const issuedMs = Number(session?.iat || 0);
        if (!Number.isNaN(revokedMs) && (!issuedMs || issuedMs < revokedMs)) {
            return { error: 'Session revoked. Please sign in again.' };
        }
    }

    if (session?.token_version && Number(account.token_version || 1) !== Number(session.token_version)) {
        return { error: 'Session expired due to version update. Please sign in again.' };
    }

    const meta = getValidityStateMeta(account);
    if (meta.isExpired && !allowExpired) {
        return {
            error: meta.awaitingApproval
                ? 'Wait for Admin Approval — আপনার ভ্যালিডিটি অ্যাডমিন অনুমোদনের অপেক্ষায় আছে।'
                : 'Validity expired. Please extend validity.',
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
            'submit_payment_sms',
            'verify_sms_payment',
            'verify_manual_payment'
        ];
        const validityAllowedActions = [
            'open_extend_validity_modal',
            'get_extend_validity_cart',
            'preview_validity_cart',
            'buy_validity'
        ];

        if (publicActions.includes(action)) {
            const ip = getClientIp(req);
            const maxReq = action === 'preview_single_license'
                ? 30
                : ['submit_payment_sms', 'verify_sms_payment', 'verify_manual_payment'].includes(action)
                    ? 25
                    : 15;
            const rl = await checkRateLimit(`${action}:${ip}`, maxReq, 60 * 1000);
            if (!rl.allowed) {
                return res.status(429).json({
                    success: false,
                    message: `অতিরিক্ত রিকোয়েস্ট পাঠানো হয়েছে। ${rl.retryAfterSec} সেকেন্ড পর আবার চেষ্টা করুন।`
                });
            }
        }

        let authCtx = null;
        if (!publicActions.includes(action)) {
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

        switch (action) {
            case 'submit_payment_sms':
            case 'verify_sms_payment':
            case 'verify_manual_payment': {
                const smsResult = await processPaymentSmsSubmission(srcPayload, company_id, actor || null);
                return res.status(smsResult.httpStatus).json(smsResult.body);
            }

            case 'request_email_change_otp': {
                const newEmail = String(srcPayload.new_email || srcPayload.email || '').trim().toLowerCase();
                if (!isValidEmailFormat(newEmail)) {
                    return res.status(400).json({
                        success: false,
                        message: 'সঠিক নতুন ইমেইল ঠিকানা দিন।'
                    });
                }

                const currentEmail = String(actor.buyer_email || '').trim().toLowerCase();
                if (currentEmail && currentEmail === newEmail) {
                    return res.status(400).json({
                        success: false,
                        message: 'নতুন ইমেইলটি ইতিমধ্যেই আপনার অ্যাকাউন্টে সেট করা আছে।'
                    });
                }

                const rl = await checkRateLimit(`email_change_otp:${compUserId}`, 5, 10 * 60 * 1000);
                if (!rl.allowed) {
                    return res.status(429).json({
                        success: false,
                        message: `অতিরিক্ত OTP অনুরোধ পাঠানো হয়েছে। ${rl.retryAfterSec} সেকেন্ড পর আবার চেষ্টা করুন।`
                    });
                }

                const otpCode = generateOtpCode6();
                const otpHash = hashOtpCode(otpCode, compUserId, newEmail);
                const expiresAtMs = Date.now() + 10 * 60 * 1000;
                const expiresAt = new Date(expiresAtMs).toISOString();

                let storedInDb = false;
                try {
                    await supabaseServer
                        .from('email_change_otps')
                        .update({ consumed_at: new Date().toISOString() })
                        .eq('composite_user_id', compUserId)
                        .is('consumed_at', null);

                    const { error: insErr } = await supabaseServer
                        .from('email_change_otps')
                        .insert([{
                            composite_user_id: compUserId,
                            company_id: String(actor.company_id || company_id || '101'),
                            new_email: newEmail,
                            otp_hash: otpHash,
                            attempts: 0,
                            max_attempts: 5,
                            expires_at: expiresAt
                        }]);
                    if (!insErr) storedInDb = true;
                } catch (_) {
                    // Fallback to signed OTP token if table is not yet created
                }

                const sentToNew = await safeSendEmail(
                    sendSystemEmail,
                    {
                        toEmail: newEmail,
                        subject: 'আপনার ইমেইল পরিবর্তনের OTP কোড',
                        text: `আপনার অ্যাকাউন্টের ইমেইল পরিবর্তন করে ${newEmail} করার জন্য নিচের ৬-ডিজিট OTP কোডটি ব্যবহার করুন:\n\nOTP: ${otpCode}\n\nএই কোডটি ১০ মিনিট পর্যন্ত কার্যকর থাকবে।`
                    },
                    'request_email_change_otp_new'
                );

                if (!sentToNew) {
                    return res.status(502).json({
                        success: false,
                        message: 'নতুন ইমেইলে OTP পাঠানো যায়নি। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।'
                    });
                }

                if (currentEmail && isValidEmailFormat(currentEmail)) {
                    await safeSendEmail(
                        sendSystemEmail,
                        {
                            toEmail: currentEmail,
                            subject: 'অ্যাকাউন্টের ইমেইল পরিবর্তনের অনুরোধ',
                            text: `আপনার অ্যাকাউন্টের রেজিস্টার্ড ইমেইল পরিবর্তন করে ${newEmail} করার জন্য একটি OTP অনুরোধ করা হয়েছে। এটি আপনি না করে থাকলে অবিলম্বে পাসওয়ার্ড পরিবর্তন করুন।`
                        },
                        'request_email_change_otp_old_alert'
                    );
                }

                const otpChallengeToken = storedInDb
                    ? null
                    : signSessionToken({
                        purpose: 'email_change_otp',
                        composite_user_id: compUserId,
                        new_email: newEmail,
                        otp_hash: otpHash,
                        exp: expiresAtMs
                    });

                return res.status(200).json({
                    success: true,
                    message: `নতুন ইমেইল (${newEmail}) এ ৬-ডিজিট OTP পাঠানো হয়েছে। ১০ মিনিটের মধ্যে যাচাই করুন।`,
                    expires_at: expiresAt,
                    otp_challenge_token: otpChallengeToken
                });
            }

            case 'verify_email_change_otp': {
                const newEmail = String(srcPayload.new_email || srcPayload.email || '').trim().toLowerCase();
                const otpCode = String(srcPayload.otp || srcPayload.otp_code || '').trim();
                const challengeToken = String(srcPayload.otp_challenge_token || '').trim();

                if (!isValidEmailFormat(newEmail) || !/^\d{6}$/.test(otpCode)) {
                    return res.status(400).json({
                        success: false,
                        message: 'সঠিক নতুন ইমেইল এবং ৬-ডিজিট OTP দিন।'
                    });
                }

                let verifiedOtp = false;
                try {
                    const { data: otpRow, error: otpErr } = await supabaseServer
                        .from('email_change_otps')
                        .select('*')
                        .eq('composite_user_id', compUserId)
                        .eq('new_email', newEmail)
                        .is('consumed_at', null)
                        .order('created_at', { ascending: false })
                        .limit(1)
                        .maybeSingle();

                    if (!otpErr && otpRow) {
                        if (Date.now() > new Date(otpRow.expires_at).getTime()) {
                            await supabaseServer
                                .from('email_change_otps')
                                .update({ consumed_at: new Date().toISOString() })
                                .eq('id', otpRow.id);
                            return res.status(400).json({
                                success: false,
                                message: 'OTP-এর মেয়াদ শেষ হয়ে গেছে। নতুন OTP অনুরোধ করুন।'
                            });
                        }

                        if (Number(otpRow.attempts || 0) >= Number(otpRow.max_attempts || 5)) {
                            await supabaseServer
                                .from('email_change_otps')
                                .update({ consumed_at: new Date().toISOString() })
                                .eq('id', otpRow.id);
                            return res.status(429).json({
                                success: false,
                                message: 'সর্বোচ্চ চেষ্টা সীমা অতিক্রম করেছে। নতুন OTP অনুরোধ করুন।'
                            });
                        }

                        if (!verifyOtpHash(otpCode, compUserId, newEmail, otpRow.otp_hash)) {
                            const nextAttempts = Number(otpRow.attempts || 0) + 1;
                            await supabaseServer
                                .from('email_change_otps')
                                .update({
                                    attempts: nextAttempts,
                                    consumed_at: nextAttempts >= Number(otpRow.max_attempts || 5) ? new Date().toISOString() : null
                                })
                                .eq('id', otpRow.id);
                            return res.status(400).json({
                                success: false,
                                message: 'ভুল OTP কোড দিয়েছেন।'
                            });
                        }

                        const { data: consumedRow } = await supabaseServer
                            .from('email_change_otps')
                            .update({ consumed_at: new Date().toISOString() })
                            .eq('id', otpRow.id)
                            .is('consumed_at', null)
                            .select('id')
                            .maybeSingle();

                        if (!consumedRow) {
                            return res.status(400).json({
                                success: false,
                                message: 'এই OTP ইতিমধ্যে ব্যবহৃত হয়েছে।'
                            });
                        }
                        verifiedOtp = true;
                    }
                } catch (_) {
                    // Fallback to challenge token verification below
                }

                if (!verifiedOtp) {
                    const parsedChallenge = verifySessionToken(challengeToken);
                    if (
                        !parsedChallenge ||
                        parsedChallenge.purpose !== 'email_change_otp' ||
                        String(parsedChallenge.composite_user_id) !== String(compUserId) ||
                        String(parsedChallenge.new_email).toLowerCase() !== newEmail ||
                        !verifyOtpHash(otpCode, compUserId, newEmail, parsedChallenge.otp_hash)
                    ) {
                        return res.status(400).json({
                            success: false,
                            message: 'OTP যাচাই করা যায়নি বা মেয়াদ শেষ হয়ে গেছে।'
                        });
                    }
                }

                const previousEmail = String(actor.buyer_email || '').trim();
                const nextTokenVersion = Number(actor.token_version || 1) + 1;

                const { error: updErr } = await supabaseServer
                    .from('accounts_master')
                    .update({
                        buyer_email: newEmail,
                        token_version: nextTokenVersion
                    })
                    .eq('id', actor.id)
                    .eq('composite_user_id', compUserId);

                if (updErr) throw updErr;

                const refreshedSessionToken = signSessionToken({
                    composite_user_id: actor.composite_user_id,
                    company_id: actor.company_id,
                    role: actor.role || 'User',
                    token_version: nextTokenVersion,
                    iat: Date.now(),
                    exp: Date.now() + 24 * 60 * 60 * 1000
                });

                if (previousEmail && isValidEmailFormat(previousEmail) && previousEmail.toLowerCase() !== newEmail) {
                    await safeSendEmail(
                        sendSystemEmail,
                        {
                            toEmail: previousEmail,
                            subject: 'আপনার অ্যাকাউন্টের ইমেইল পরিবর্তন সম্পন্ন হয়েছে',
                            text: `আপনার অ্যাকাউন্টের রেজিস্টার্ড ইমেইল পরিবর্তন করে ${newEmail} করা হয়েছে।`
                        },
                        'verify_email_change_otp_old_confirm'
                    );
                }

                return res.status(200).json({
                    success: true,
                    message: 'ইমেইল সফলভাবে ভেরিফাই ও আপডেট হয়েছে।',
                    buyer_email: newEmail,
                    session_token: refreshedSessionToken
                });
            }

            case 'recover_password': {
                const userName = String(srcPayload.user_name || srcPayload.username || '').trim();
                const buyerMobile = String(srcPayload.buyer_mobile || srcPayload.mobile || '').trim();
                const cid = String(srcPayload.company_id || company_id || '101').trim() || '101';

                if (!userName || !buyerMobile) {
                    return res.status(400).json({
                        success: false,
                        ok: false,
                        error: 'user_name এবং buyer_mobile দুটোই আবশ্যক।'
                    });
                }

                const { data: candidates, error: recErr } = await supabaseServer
                    .from('accounts_master')
                    .select('id, user_id, user_name, password, buyer_email, buyer_mobile, status, token_version')
                    .eq('company_id', cid)
                    .ilike('user_name', userName);

                if (recErr) throw recErr;

                const reqDigits = normalizePhoneDigits(buyerMobile);
                const matched = (candidates || []).find((acc) => {
                    const accDigits = normalizePhoneDigits(acc.buyer_mobile);
                    return (
                        String(acc.buyer_mobile || '').trim() === buyerMobile ||
                        (reqDigits.length >= 7 && accDigits.endsWith(reqDigits.slice(-10)))
                    );
                });

                if (!matched) {
                    return res.status(404).json({
                        success: false,
                        ok: false,
                        error: 'প্রদত্ত ইউজারনেম এবং মোবাইল নম্বরের সাথে কোনো অ্যাকাউন্ট মিলেনি।'
                    });
                }

                const nextPassword = generateStrongPassword8(8);
                const hashedPassword = hashPassword(nextPassword);
                const nextTokenVersion = Number(matched.token_version || 1) + 1;

                const { data: updatedAcc, error: updErr } = await supabaseServer
                    .from('accounts_master')
                    .update({
                        password: hashedPassword,
                        token_version: nextTokenVersion
                    })
                    .eq('id', matched.id)
                    .select('id, user_id, user_name, buyer_email, buyer_mobile')
                    .single();

                if (updErr) throw updErr;

                const targetEmail = resolveVerifiedEmail(updatedAcc?.buyer_email, matched.buyer_email);
                const maskedEmail = maskEmailAddress(targetEmail);
                let emailSent = false;

                if (targetEmail) {
                    emailSent = await safeSendEmail(
                        sendPasswordChangedEmail,
                        {
                            toEmail: targetEmail,
                            newUserName: updatedAcc?.user_name || matched.user_name,
                            newPassword: nextPassword
                        },
                        'recover_password'
                    );
                }

                return res.status(200).json({
                    success: true,
                    ok: true,
                    password_reset: true,
                    email_sent: emailSent,
                    message: emailSent
                        ? `নতুন পাসওয়ার্ড সেট করা হয়েছে এবং রেজিস্টার্ড ইমেইল (${maskedEmail}) এ পাঠানো হয়েছে।`
                        : 'নতুন পাসওয়ার্ড সেট করা হয়েছে।',
                    user_name: updatedAcc?.user_name || matched.user_name,
                    buyer_email_masked: maskedEmail
                });
            }

            case 'auth_login': {
                const username = String(payload.username || payload.user_name || '').trim();
                const password = String(payload.password || '').trim();
                if (!username || !password) {
                    return res.status(400).json({ success: false, message: 'ইউজারনেম এবং পাসওয়ার্ড দিন।' });
                }

                const { data: vaultRow } = await supabaseServer
                    .from('super_admin_vault')
                    .select('*')
                    .eq('admin_id', username)
                    .maybeSingle();

                const isSuperAdmin = Boolean(vaultRow && verifyPassword(password, String(vaultRow.password).trim()));

                if (!isSuperAdmin) {
                    return res.status(401).json({ success: false, message: 'ভুল এডমিন আইডি বা পাসওয়ার্ড!' });
                }

                const sessionToken = signSessionToken({
                    composite_user_id: username,
                    user_id: username,
                    company_id: String(company_id || '101'),
                    role: 'SuperAdmin',
                    iat: Date.now(),
                    exp: Date.now() + 24 * 60 * 60 * 1000
                });

                return res.status(200).json({
                    success: true,
                    session_token: sessionToken,
                    role: 'SuperAdmin'
                });
            }

            case 'open_extend_validity_modal':
            case 'get_extend_validity_cart': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const meta = authCtx?.meta || getValidityStateMeta(actor);
                const initialItems = Array.isArray(payload.items) ? payload.items : [];
                const cartPreview = calculateValidityWithRules(
                    initialItems,
                    pricing,
                    Boolean(payload.use_coupon_wallet),
                    Number(actor.wallet_balance || 0)
                );

                return res.status(200).json({
                    success: true,
                    open_extend_validity_modal: true,
                    open_validity_modal: true,
                    modal_type: meta.modalType,
                    modal_action: 'OPEN_EXTEND_VALIDITY_MODAL',
                    expired: meta.isExpired,
                    awaiting_validity_approval: meta.awaitingApproval,
                    pending_validity_days: meta.pendingDays,
                    validity_approval_status: meta.approvalStatus,
                    wallet_balance: Number(actor.wallet_balance || 0),
                    pricing_config: pricing,
                    cart_preview: cartPreview
                });
            }

            case 'fetch_pending_approvals': {
                const targetCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const scopeCheck = assertAdminScope(actor, targetCid);
                if (!scopeCheck.ok) {
                    return res.status(scopeCheck.status).json({ success: false, message: scopeCheck.message });
                }

                const [licRes, valRes] = await Promise.all([
                    supabaseServer
                        .from('accounts_master')
                        .select('id, company_id, user_id, composite_user_id, role, status, request_type, lot_id, owner_id, buyer_name, buyer_mobile, buyer_email, coupon_code, wallet_balance, validity_days, upline_id, created_at, user_name, activated_at, validity_expires_at, pending_validity_days, validity_approval_status')
                        .eq('company_id', targetCid)
                        .eq('status', 'Pending')
                        .order('id', { ascending: true }),
                    supabaseServer
                        .from('validity_extension_requests')
                        .select('*')
                        .eq('company_id', targetCid)
                        .eq('status', 'Admin Approval')
                        .order('id', { ascending: true })
                ]);

                if (licRes.error) throw licRes.error;
                if (valRes.error) throw valRes.error;

                return res.status(200).json({
                    success: true,
                    pending_licenses: licRes.data || [],
                    pending_validity: valRes.data || []
                });
            }

            case 'fetch_supervisors_and_accounts': {
                const targetCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const scopeCheck = assertAdminScope(actor, targetCid);
                if (!scopeCheck.ok) {
                    return res.status(scopeCheck.status).json({ success: false, message: scopeCheck.message });
                }

                const { data, error } = await supabaseServer
                    .from('accounts_master')
                    .select('id, company_id, user_id, composite_user_id, role, status, request_type, lot_id, owner_id, buyer_name, buyer_mobile, buyer_email, coupon_code, wallet_balance, validity_days, upline_id, created_at, user_name, activated_at, validity_expires_at, pending_validity_days, validity_approval_status, token_version, session_revoked_at')
                    .eq('company_id', targetCid)
                    .order('id', { ascending: true });

                if (error) throw error;
                return res.status(200).json({ success: true, accounts: data || [] });
            }

            case 'decide_pending_approval': {
                const targetCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const scopeCheck = assertAdminScope(actor, targetCid);
                if (!scopeCheck.ok) {
                    return res.status(scopeCheck.status).json({ success: false, message: scopeCheck.message });
                }

                const isSuper = actor.role === 'SuperAdmin';
                const approvalType = String(payload.approval_type || '').trim();
                const decision = String(payload.decision || 'Approved').trim() === 'Rejected' ? 'Rejected' : 'Approved';
                const requestId = toPositiveInt(payload.request_id);
                const compUid = String(payload.composite_user_id || '').trim();

                if (approvalType === 'validity') {
                    if (!requestId) {
                        return res.status(400).json({ success: false, message: 'Validity Request ID প্রয়োজন।' });
                    }

                    if (decision === 'Rejected') {
                        let rejQuery = supabaseServer
                            .from('validity_extension_requests')
                            .update({ status: 'Rejected' })
                            .eq('id', requestId);
                        if (!isSuper) rejQuery = rejQuery.eq('company_id', targetCid);

                        const { data: reqRow, error: rejErr } = await rejQuery.select().single();
                        if (rejErr || !reqRow) {
                            return res.status(404).json({ success: false, message: 'Validity request not found in scope.' });
                        }

                        if (reqRow?.composite_user_id) {
                            await supabaseServer
                                .from('accounts_master')
                                .update({ pending_validity_days: 0, validity_approval_status: 'Rejected' })
                                .eq('composite_user_id', reqRow.composite_user_id);
                        }
                        return res.status(200).json({ success: true, decision: 'Rejected', data: reqRow });
                    }

                    const { data, error } = await supabaseServer.rpc('approve_validity_extension', {
                        p_request_id: requestId,
                        p_company_id: targetCid,
                        p_is_super_admin: isSuper
                    });
                    if (error) {
                        const fallbackRow = await applyValidityExtensionDirect(requestId, targetCid, isSuper);
                        return res.status(200).json({ success: true, decision: 'Approved', approved: fallbackRow });
                    }
                    return res.status(200).json({ success: true, decision: 'Approved', approved: Array.isArray(data) ? data[0] : data });
                }

                const updatedAccount = await approveSingleLicenseRequest({
                    request_id: requestId || null,
                    composite_user_id: compUid,
                    decision
                }, targetCid, isSuper);
                const { password: _omitAccPw, ...safeApprovedAcc } = updatedAccount || {};
                return res.status(200).json({ success: true, decision, data: safeApprovedAcc });
            }

            case 'fetch_chats': {
                const targetCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const channel = sanitizeChatChannel(payload.channel);

                const { data, error } = await supabaseServer
                    .from('forum_chat')
                    .select('*')
                    .eq('company_id', targetCid)
                    .eq('chat_channel', channel)
                    .order('created_at', { ascending: true });

                if (error) throw error;
                return res.status(200).json({ success: true, messages: data || [] });
            }

            case 'authenticate_user': {
                const userName = String(payload.user_name || '').trim();
                const password = String(payload.password || '').trim();
                if (!userName || !password) {
                    return res.status(400).json({ success: false, message: 'ইউজারনেম এবং পাসওয়ার্ড উভয়ই দিন।' });
                }

                const { data, error } = await supabaseServer
                    .from('accounts_master')
                    .select('*')
                    .eq('company_id', company_id)
                    .eq('user_name', userName)
                    .maybeSingle();

                if (error || !data || !verifyPassword(password, data.password)) {
                    return res.status(401).json({ success: false, message: 'ভুল ইউজারনেম অথবা পাসওয়ার্ড!' });
                }
                if (data.status === 'Pending') {
                    return res.status(403).json({ success: false, message: 'আপনার অ্যাকাউন্টটি এখনো পেন্ডিং রয়েছে।' });
                }

                const meta = getValidityStateMeta(data);
                const pricing = await loadPricingRules(data.company_id || company_id);
                const sessionToken = signSessionToken({
                    composite_user_id: data.composite_user_id,
                    company_id: data.company_id,
                    role: data.role || 'User',
                    token_version: Number(data.token_version || 1),
                    iat: Date.now(),
                    exp: Date.now() + 24 * 60 * 60 * 1000
                });

                const { password: _omit, ...safeUser } = data;
                const fixedCoupon = computeFixedCouponCode(data.user_id, data.buyer_mobile);
                return res.status(200).json({
                    success: true,
                    session_token: sessionToken,
                    open_extend_validity_modal: meta.openExtendValidityModal,
                    open_validity_modal: meta.openValidityModal,
                    modal_type: meta.modalType,
                    modal_action: meta.modalAction,
                    pricing_config: pricing,
                    user: {
                        ...safeUser,
                        coupon_code: data.coupon_code || fixedCoupon,
                        fixed_coupon_code: fixedCoupon,
                        validity_expires_at: meta.validityExpiresAt,
                        is_validity_expired: meta.isExpired,
                        pending_validity_days: meta.pendingDays,
                        validity_approval_status: meta.approvalStatus,
                        awaiting_validity_approval: meta.awaitingApproval
                    }
                });
            }

            case 'fetch_dashboard_data': {
                const activeCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const privileged = isAdminRole(actor?.role);

                const accountSelectCols = privileged
                    ? 'id, company_id, user_id, user_name, composite_user_id, role, status, request_type, lot_id, owner_id, buyer_name, buyer_mobile, buyer_email, coupon_code, upline_id, wallet_balance, validity_expires_at, activated_at, validity_days, pending_validity_days, validity_approval_status, token_version, session_revoked_at'
                    : 'id, company_id, user_id, user_name, composite_user_id, role, status, request_type, lot_id, owner_id, coupon_code, wallet_balance, validity_expires_at, activated_at, validity_days';

                const [incExp, loansRec, loansPay, marketExp, accounts, chats, pricing] = await Promise.all([
                    supabaseServer.from('income_expense').select('*').eq('composite_user_id', compUserId)
                        .order('income_expense_date', { ascending: false }).order('created_at', { ascending: false }),
                    supabaseServer.from('loan_records').select('*').eq('composite_user_id', compUserId)
                        .eq('loan_records_direction', 'receivable').order('loan_records_entry_date', { ascending: false }),
                    supabaseServer.from('loan_records').select('*').eq('composite_user_id', compUserId)
                        .eq('loan_records_direction', 'payable').order('loan_records_entry_date', { ascending: false }),
                    supabaseServer.from('income_expense').select('*').eq('composite_user_id', compUserId)
                        .eq('income_expense_type', 'expense').order('income_expense_date', { ascending: false }).order('created_at', { ascending: false }),
                    supabaseServer.from('accounts_master')
                        .select(accountSelectCols)
                        .eq('company_id', activeCid),
                    supabaseServer.from('forum_chat').select('*')
                        .eq('company_id', activeCid).eq('chat_channel', 'Public_Forum').order('created_at', { ascending: true }),
                    loadPricingRules(activeCid)
                ]);

                const norm = (rows) => (rows || []).map((r) => ({
                    ...r,
                    loan_records_status: normalizeLoanStatus(r.loan_records_status, r.loan_records_settled_date)
                }));

                const normalizedAccounts = (accounts.data || []).map((acc) => {
                    const isSelf = String(acc.composite_user_id || '') === String(compUserId || '');
                    const fixedCoupon = computeFixedCouponCode(acc.user_id, isSelf ? actor?.buyer_mobile : '');
                    const baseRow = {
                        ...acc,
                        coupon_code: acc.coupon_code || fixedCoupon,
                        fixed_coupon_code: fixedCoupon
                    };
                    if (!privileged && !isSelf) {
                        delete baseRow.buyer_mobile;
                        delete baseRow.buyer_email;
                        delete baseRow.wallet_balance;
                        delete baseRow.upline_id;
                        delete baseRow.token_version;
                        delete baseRow.session_revoked_at;
                    }
                    return baseRow;
                });

                const monthlySummary = await fetchMonthlySummaryWithFallback(
                    compUserId,
                    incExp.data || [],
                    marketExp.data || []
                );

                return res.status(200).json({
                    success: true,
                    income_expenses: incExp.data || [],
                    loans_receivable: norm(loansRec.data),
                    loans_payable: norm(loansPay.data),
                    daily_expenses: marketExp.data || [],
                    monthly_summary: monthlySummary,
                    accounts: normalizedAccounts,
                    public_chats: chats.data || [],
                    pricing_config: pricing
                });
            }

            case 'user_password_change': {
                const oldPass = String(payload.old_password || '');
                const newPass = String(payload.new_password || '');
                const newUserName = String(payload.new_username || actor.user_name).trim();

                if (!oldPass || !newPass || newPass.length < 6) {
                    return res.status(400).json({ success: false, message: 'সঠিক পুরাতন ও কমপক্ষে ৬ অক্ষরের নতুন পাসওয়ার্ড দিন।' });
                }
                if (!verifyPassword(oldPass, actor.password)) {
                    return res.status(401).json({ success: false, message: 'পুরাতন পাসওয়ার্ডটি ভুল দিয়েছেন!' });
                }

                const nextVersion = Number(actor.token_version || 1) + 1;
                const hashedNewPass = hashPassword(newPass);

                const { error } = await supabaseServer
                    .from('accounts_master')
                    .update({
                        user_name: newUserName,
                        password: hashedNewPass,
                        token_version: nextVersion
                    })
                    .eq('composite_user_id', compUserId);
                if (error) throw error;

                const verifiedRecipient = resolveVerifiedEmail(actor.buyer_email);
                await safeSendEmail(
                    sendPasswordChangedEmail,
                    {
                        toEmail: verifiedRecipient,
                        newUserName,
                        newPassword: newPass
                    },
                    'user_password_change'
                );

                return res.status(200).json({
                    success: true,
                    message: `ইউজারনেম ও পাসওয়ার্ড আপডেট হয়েছে! (${maskEmailAddress(verifiedRecipient) || 'N/A'})`
                });
            }

            case 'save_income_expense':
            case 'insert_income_expense': {
                const rec = payload.record || payload;
                const amount = roundMoney(Number(rec.amount ?? rec.income_expense_amount ?? 0));
                const desc = String(rec.desc ?? rec.description ?? rec.income_expense_description ?? '').trim();
                if (!desc || !(amount > 0)) {
                    return res.status(400).json({ success: false, message: 'সঠিক Description ও Amount দিন।' });
                }

                const normalizedType = normalizeIncomeExpenseType(rec.type || rec.entry_type || rec.income_expense_type || 'income');
                const type = normalizedType === 'incomededuction' ? 'income' : normalizedType;
                const status = String(rec.status || rec.income_expense_status || 'Paid').trim().toLowerCase() === 'due' ? 'Due' : 'Paid';

                const { data, error } = await supabaseServer
                    .from('income_expense')
                    .insert([{
                        composite_user_id: compUserId,
                        income_expense_type: type,
                        income_expense_date: rec.date || rec.entry_date || rec.income_expense_date || new Date().toISOString().slice(0, 10),
                        income_expense_description: desc,
                        income_expense_amount: amount,
                        income_expense_status: status
                    }])
                    .select()
                    .single();
                if (error) throw error;

                return res.status(200).json({ ok: true, success: true, data });
            }

            case 'update_income_expense_status': {
                const id = toPositiveInt(body.id ?? payload.id);
                const status = String(body.status ?? payload.status ?? 'Paid').trim().toLowerCase() === 'due' ? 'Due' : 'Paid';
                if (!id) return res.status(400).json({ success: false, message: 'Valid id is required.' });

                const { data: updated, error } = await supabaseServer
                    .from('income_expense')
                    .update({ income_expense_status: status })
                    .eq('id', id)
                    .eq('composite_user_id', compUserId)
                    .select()
                    .single();
                if (error) throw error;

                if (updated && status === 'Paid') {
                    await supabaseServer
                        .from('loan_records')
                        .update({ loan_records_status: 'Paid', loan_records_settled_date: new Date().toISOString().slice(0, 10) })
                        .eq('composite_user_id', compUserId)
                        .ilike('loan_records_description', `%[ExpDue#${updated.id}]%`);
                }

                return res.status(200).json({ ok: true, success: true, data: updated });
            }

            case 'delete_income_expense':
            case 'delete_income_entries':
            case 'delete_invest_entries':
            case 'delete_market_expenses': {
                const ids = extractDeleteIds(body, payload);
                if (!ids.length) return res.status(400).json({ success: false, message: 'Valid ids array is required.' });

                let q = supabaseServer.from('income_expense').delete().in('id', ids).eq('composite_user_id', compUserId);
                if (action === 'delete_market_expenses') q = q.eq('income_expense_type', 'expense');
                if (action === 'delete_invest_entries') q = q.eq('income_expense_type', 'invest');

                const { data, error } = await q.select('id');
                if (error) throw error;
                return res.status(200).json({ ok: true, success: true, deleted: (data || []).length, ids });
            }

            case 'save_loan':
            case 'insert_loan_record': {
                const rec = payload.record || payload;
                const amount = roundMoney(Number(rec.amount ?? rec.loan_records_amount ?? 0));
                const desc = String(rec.description ?? rec.person_name ?? rec.loan_records_description ?? '').trim();
                if (!desc || !(amount > 0)) {
                    return res.status(400).json({ success: false, message: 'সঠিক Description ও Amount দিন।' });
                }

                const rawDir = String(rec.direction || rec.category || rec.loan_type || rec.loan_records_direction || 'receivable').toLowerCase();
                const direction = rawDir === 'payable' ? 'payable' : 'receivable';
                const settledDate = rec.settled_date || rec.settle_date || rec.loan_records_settled_date || null;
                const status = normalizeLoanStatus(rec.status ?? rec.loan_records_status ?? 'Due', settledDate);

                const { data: inserted, error } = await supabaseServer
                    .from('loan_records')
                    .insert([{
                        composite_user_id: compUserId,
                        loan_records_direction: direction,
                        loan_records_description: desc,
                        loan_records_amount: amount,
                        loan_records_entry_date: rec.entry_date || rec.date || rec.loan_records_entry_date || new Date().toISOString().slice(0, 10),
                        loan_records_settled_date: settledDate,
                        loan_records_extra_amount: Math.max(0, roundMoney(Number(rec.extra_amount ?? rec.loan_records_extra_amount ?? 0) || 0)),
                        loan_records_status: status,
                        loan_records_source: String(rec.source ?? rec.loan_records_source ?? 'Ledger').trim()
                    }])
                    .select()
                    .single();
                if (error) throw error;

                return res.status(200).json({ ok: true, success: true, data: inserted });
            }

            case 'settle_loan':
            case 'settle_loan_record': {
                const rec = payload.record || payload;
                const recId = toPositiveInt(rec.id);
                if (!recId) return res.status(400).json({ success: false, message: 'Valid id is required.' });

                const { data: existing, error: fetchErr } = await supabaseServer
                    .from('loan_records').select('*').eq('id', recId).eq('composite_user_id', compUserId).single();
                if (fetchErr || !existing) return res.status(404).json({ success: false, message: 'Loan record not found.' });

                const settledDate = rec.loan_records_settled_date || rec.settled_date || rec.settle_date || new Date().toISOString().slice(0, 10);
                const nextStatus = normalizeLoanStatus(rec.loan_records_status ?? rec.status ?? 'Paid', settledDate);
                const nextExtra = Math.max(0, roundMoney(Number(rec.loan_records_extra_amount ?? rec.extra_amount ?? existing.loan_records_extra_amount ?? 0) || 0));

                const { data: updated, error } = await supabaseServer
                    .from('loan_records')
                    .update({ loan_records_status: nextStatus, loan_records_settled_date: settledDate, loan_records_extra_amount: nextExtra })
                    .eq('id', recId).eq('composite_user_id', compUserId).select().single();
                if (error) throw error;

                return res.status(200).json({ ok: true, success: true, data: updated });
            }

            case 'delete_loan_records':
            case 'delete_loan_entries':
            case 'delete_loans': {
                const ids = extractDeleteIds(body, payload);
                if (!ids.length) return res.status(400).json({ success: false, message: 'Valid ids array is required.' });
                const { data, error } = await supabaseServer.from('loan_records').delete().in('id', ids).eq('composite_user_id', compUserId).select('id');
                if (error) throw error;
                return res.status(200).json({ ok: true, success: true, deleted: (data || []).length, ids });
            }

            case 'save_market_expense': {
                const amount = roundMoney(Number(payload.amount ?? 0));
                const desc = String(payload.description ?? payload.desc ?? '').trim();
                if (!desc || !(amount > 0)) {
                    return res.status(400).json({ success: false, message: 'সঠিক Description ও Amount দিন।' });
                }

                const cleanStatus = String(payload.status || 'Paid').trim().toLowerCase() === 'due' ? 'Due' : 'Paid';
                const expDate = payload.expense_date || payload.date || new Date().toISOString().slice(0, 10);

                const { data: insertedExp, error } = await supabaseServer
                    .from('income_expense')
                    .insert([{
                        composite_user_id: compUserId,
                        income_expense_type: 'expense',
                        income_expense_date: expDate,
                        income_expense_description: desc,
                        income_expense_amount: amount,
                        income_expense_status: cleanStatus
                    }])
                    .select()
                    .single();
                if (error) throw error;

                if (cleanStatus === 'Due') {
                    await supabaseServer.from('loan_records').insert([{
                        composite_user_id: compUserId,
                        loan_records_direction: 'payable',
                        loan_records_description: `${desc} [ExpDue#${insertedExp.id}]`,
                        loan_records_amount: amount,
                        loan_records_entry_date: expDate,
                        loan_records_settled_date: null,
                        loan_records_extra_amount: 0,
                        loan_records_status: 'Due',
                        loan_records_source: 'Daily Expense'
                    }]);
                }

                return res.status(200).json({ success: true, data: insertedExp });
            }

            case 'preview_lot_purchase': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const summary = calculateLotWithRules(
                    payload.quantity,
                    pricing,
                    Boolean(payload.use_coupon_wallet),
                    Number(actor.wallet_balance || 0)
                );
                return res.status(200).json({
                    success: true,
                    summary: {
                        ...summary,
                        walletBalance: Number(actor.wallet_balance || 0),
                        payment_method: 'Online Payment Gateway'
                    }
                });
            }

            case 'buy_lot': {
                const qty = Math.min(2000, Math.max(1, parseInt(payload.quantity, 10) || 1));
                const lotId = String(payload.lot_id || '').trim();
                if (!lotId) return res.status(400).json({ success: false, message: 'Lot ID প্রয়োজন।' });

                const cid = String(actor.company_id || company_id || '101').trim() || '101';
                const pricing = await loadPricingRules(cid);
                const useWallet = Boolean(payload.use_coupon_wallet);
                const currentWallet = Number(actor.wallet_balance || 0);
                const calc = calculateLotWithRules(qty, pricing, useWallet, currentWallet);

                const gatewayInfo = await verifyPaymentForNextStep({
                    gatewayRef: payload.gateway_ref || payload.trx_id,
                    expectedAmount: calc.payableAmount,
                    companyId: cid,
                    compositeUserId: compUserId,
                    contextType: 'BUY_LOT'
                });
                if (!gatewayInfo.verified) {
                    return res.status(400).json({ success: false, message: gatewayInfo.message || 'পেমেন্ট গেটওয়ে ভেরিফিকেশন ব্যর্থ হয়েছে।' });
                }

                if (useWallet && calc.walletDeducted > 0) {
                    const { data: dedRes, error: wErr } = await supabaseServer.rpc('deduct_wallet_balance_atomic', {
                        p_account_id: actor.id,
                        p_deduct_amount: calc.walletDeducted
                    });
                    if (wErr) throw wErr;
                    const dedObj = Array.isArray(dedRes) ? dedRes[0] : dedRes;
                    if (!dedObj?.ok) {
                        return res.status(400).json({ success: false, message: dedObj?.message || 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।' });
                    }
                }

                const plainCredentials = [];
                const rows = Array.from({ length: qty }, (_, i) => {
                    const generatedUserId = `sub_${lotId.toLowerCase().replace(/[^a-z0-9]/g, '')}_${String(i + 1).padStart(2, '0')}`;
                    const generatedCompositeUserId = `${cid}_${generatedUserId}`;
                    const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
                    const uniquePassword = generateStrongPassword8(8);
                    plainCredentials.push({
                        user_id: generatedUserId,
                        composite_user_id: generatedCompositeUserId,
                        user_name: generatedUserName,
                        password: uniquePassword
                    });

                    return {
                        company_id: cid,
                        user_id: generatedUserId,
                        composite_user_id: generatedCompositeUserId,
                        user_name: generatedUserName,
                        password: hashPassword(uniquePassword),
                        coupon_code: computeFixedCouponCode(generatedUserId),
                        role: 'User',
                        status: 'In_Stock',
                        request_type: 'Lot',
                        lot_id: lotId,
                        owner_id: compUserId,
                        upline_id: compUserId,
                        wallet_balance: 0.0,
                        validity_days: 30,
                        pending_validity_days: 0,
                        validity_approval_status: 'NONE',
                        token_version: 1,
                        trx_history_log: '',
                        cumulative_trx_total: 0
                    };
                });

                const { data: insertedRows, error } = await supabaseServer
                    .from('accounts_master')
                    .insert(rows)
                    .select('id, company_id, user_id, composite_user_id, user_name, coupon_code, role, status, request_type, lot_id, owner_id, upline_id, wallet_balance, validity_days');
                if (error) throw error;

                const finalSubAccounts = insertedRows || [];
                const emailSubAccounts = plainCredentials.map((cred) => ({
                    ...cred,
                    lot_id: lotId
                }));
                const buyerMail = resolveVerifiedEmail(actor.buyer_email, payload.buyer_email);

                await safeSendEmail(
                    sendNewLotEmail,
                    {
                        toEmail: buyerMail,
                        lotId,
                        subAccounts: emailSubAccounts
                    },
                    'buy_lot'
                );

                return res.status(200).json({
                    success: true,
                    verified: true,
                    message: 'Lot purchased successfully.',
                    summary: calc,
                    gateway: gatewayInfo,
                    created_count: finalSubAccounts.length,
                    data: finalSubAccounts
                });
            }

            case 'process_id_sale_cashback': {
                const soldItemId = toPositiveInt(payload.sold_item_id);
                const { buyer_name, buyer_mobile, buyer_email } = payload;
                if (!soldItemId) return res.status(400).json({ success: false, message: 'Valid sold item required.' });

                const { data: soldItem, error: soldErr } = await supabaseServer
                    .from('accounts_master')
                    .select('id, user_id, user_name, owner_id, status')
                    .eq('id', soldItemId)
                    .eq('owner_id', compUserId)
                    .eq('status', 'In_Stock')
                    .single();
                if (soldErr || !soldItem) {
                    return res.status(404).json({ success: false, message: 'Stock item not found or already sold.' });
                }

                const tempPlainPass = generateStrongPassword8(8);
                const hashedTempPass = hashPassword(tempPlainPass);
                const fixedCoupon = computeFixedCouponCode(actor.user_id, actor.buyer_mobile);
                const cleanBuyerEmail = isValidEmailFormat(buyer_email) ? String(buyer_email).trim() : null;

                const { data: rpcRes, error: rpcErr } = await supabaseServer.rpc('process_id_sale_cashback_rpc', {
                    p_seller_composite_user_id: compUserId,
                    p_sold_item_id: soldItemId,
                    p_buyer_name: buyer_name || null,
                    p_buyer_mobile: buyer_mobile || null,
                    p_buyer_email: cleanBuyerEmail,
                    p_hashed_password: hashedTempPass,
                    p_fixed_coupon: fixedCoupon,
                    p_direct_bonus: 8.0,
                    p_chain_pool: 2.0,
                    p_validity_days: 30
                });
                if (rpcErr) throw rpcErr;

                const rpcObj = Array.isArray(rpcRes) ? rpcRes[0] : rpcRes;
                if (!rpcObj?.ok) {
                    return res.status(400).json({
                        success: false,
                        message: rpcObj?.message || 'Sale and cashback failed.'
                    });
                }

                const updatedSoldItem = rpcObj.data || null;
                const verifiedSaleRecipient = resolveVerifiedEmail(
                    updatedSoldItem?.buyer_email,
                    cleanBuyerEmail || actor.buyer_email
                );

                await safeSendEmail(
                    sendSoldIdEmail,
                    {
                        toEmail: verifiedSaleRecipient,
                        buyerName: updatedSoldItem?.buyer_name || buyer_name,
                        userName: updatedSoldItem?.user_name || soldItem.user_name,
                        password: tempPlainPass
                    },
                    'process_id_sale_cashback'
                );

                return res.status(200).json({
                    success: true,
                    message: rpcObj.message || 'Sale and cashback processed.',
                    data: updatedSoldItem
                });
            }

           case 'register_new_license': {
    const name = String(payload.name || '').trim();
    const mobile = String(payload.mobile || '').trim();
    const email = String(payload.email || '').trim().toLowerCase();

    if (!name || !isValidPhoneFormat(mobile) || (email && !isValidEmailFormat(email))) {
        return res.status(400).json({
            success: false,
            message: 'নাম, মোবাইল এবং ইমেইল সঠিকভাবে দিন।'
        });
    }

    const cid = String(company_id || '101').trim() || '101';
    const pricing = await loadPricingRules(cid);
    const summary = calculateSingleIdWithRules(pricing, false, 0);
    const requestedRef = String(payload.gateway_ref || payload.trx_id || '').trim().toUpperCase();
    const isGatewaySuccess = Boolean(payload.gateway_verified || String(payload.payment_source || '').toUpperCase() === 'ONLINE_GATEWAY_SUCCESS');
    const isSmsFallbackVerified = Boolean(payload.sms_verified);

    let gatewayInfo = null;
    if (isGatewaySuccess && requestedRef) {
        gatewayInfo = {
            verified: true,
            gateway_code: 'ONLINE_GATEWAY_SUCCESS',
            payment_method: String(payload.payment_method || 'Online Payment Gateway').trim(),
            gateway_ref: requestedRef,
            amount: normalizePositiveAmount(payload.amount) ?? summary.payableAmount,
            status: 'VERIFIED_AND_CONSUMED'
        };
    } else {
        gatewayInfo = await verifyPaymentForNextStep({
            gatewayRef: requestedRef,
            expectedAmount: summary.payableAmount,
            companyId: cid,
            compositeUserId: null,
            contextType: 'NEW_LICENSE'
        });
        if (!gatewayInfo?.verified) {
            return res.status(400).json({
                success: false,
                verified: false,
                message: gatewayInfo?.message || 'পেমেন্ট ও SMS ভেরিফিকেশন সম্পন্ন হয়নি।'
            });
        }
    }

    const shouldActivateNow = Boolean(payload.activate_immediately || isGatewaySuccess || isSmsFallbackVerified);
    const nowIso = new Date().toISOString();
    const validityDays = 30;
    const expiresAtIso = shouldActivateNow
        ? new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000).toISOString()
        : null;

    const adminId = `${cid}_admin`;
    const generatedUserId = `user_${Date.now().toString().slice(-4)}_${crypto.randomInt(100, 999)}`;
    const generatedCompositeUserId = `${cid}_${generatedUserId}`;
    const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
    const requestedPw = String(payload.password || payload.initial_password || '').trim();
    const generatedPassword = isStrongPassword8(requestedPw) ? requestedPw : generateStrongPassword8(8);
    const hashedPassword = hashPassword(generatedPassword);

    const mobileLast4 = String(mobile).replace(/\D/g, '').slice(-4);
    const couponCode = computeFixedCouponCode(mobileLast4 || generatedUserId, mobile);

    const paidAmt = roundMoney(gatewayInfo?.amount ?? summary.payableAmount);
    const finalRef = String(gatewayInfo?.gateway_ref || requestedRef || '').trim().toUpperCase();
    const sourceTag = isGatewaySuccess ? 'GATEWAY_OK' : 'SMS_VERIFIED_TRUE';
    const trxLogEntry = finalRef
        ? `[${nowIso}] NEW_LICENSE (${sourceTag}) | Trx:${finalRef} | Amt:${paidAmt}`
        : `[${nowIso}] NEW_LICENSE (${sourceTag}) | Amt:${paidAmt}`;

    const { data: createdRow, error } = await supabaseServer
        .from('accounts_master')
        .insert([{
            company_id: cid,
            user_id: generatedUserId,
            composite_user_id: generatedCompositeUserId,
            user_name: generatedUserName,
            password: hashedPassword,
            coupon_code: couponCode,
            role: 'User',
            status: shouldActivateNow ? 'Active' : 'Pending',
            request_type: 'Single',
            owner_id: adminId,
            upline_id: adminId,
            buyer_name: name,
            buyer_mobile: mobile,
            buyer_email: email,
            wallet_balance: 0.0,
            validity_days: validityDays,
            activated_at: shouldActivateNow ? nowIso : null,
            validity_expires_at: expiresAtIso,
            pending_validity_days: 0,
            validity_approval_status: shouldActivateNow ? 'Approved' : 'NONE',
            token_version: 1,
            trx_history_log: trxLogEntry,
            cumulative_trx_total: paidAmt
        }])
        .select('id, company_id, user_id, composite_user_id, user_name, coupon_code, role, status, request_type, owner_id, upline_id, buyer_name, buyer_mobile, buyer_email, wallet_balance, validity_days, activated_at, validity_expires_at')
        .single();
    if (error) throw error;

    const finalCompositeId = createdRow?.composite_user_id || generatedCompositeUserId;

    await bindCompositeUserIdToPaymentRecords({
        gatewayRef: finalRef,
        companyId: cid,
        compositeUserId: finalCompositeId,
        amount: paidAmt,
        contextType: 'NEW_LICENSE'
    });

    const verifiedNewRecipient = resolveVerifiedEmail(createdRow?.buyer_email, email);
    await safeSendEmail(
        sendNewLicenseEmail,
        {
            toEmail: verifiedNewRecipient,
            buyerName: name,
            userName: createdRow?.user_name || generatedUserName,
            password: generatedPassword
        },
        'register_new_license'
    );

    return res.status(200).json({
        success: true,
        verified: true,
        activated: shouldActivateNow,
        message: shouldActivateNow
            ? 'Single license created and activated.'
            : 'Single license request submitted.',
        data: createdRow,
        processed_account: {
            user_id: createdRow?.user_id || generatedUserId,
            composite_user_id: finalCompositeId,
            user_name: createdRow?.user_name || generatedUserName,
            coupon_code: createdRow?.coupon_code || couponCode,
            status: createdRow?.status || (shouldActivateNow ? 'Active' : 'Pending'),
            request_type: 'Single'
        },
        summary: {
            ...summary,
            payableAmount: paidAmt,
            payment_method: gatewayInfo?.payment_method || 'Online Payment Gateway'
        },
        gateway: gatewayInfo
    });
}

            case 'preview_validity_cart': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const walletBalance = Number(actor.wallet_balance || 0);
                const summary = calculateValidityWithRules(payload.items || [], pricing, Boolean(payload.use_coupon_wallet), walletBalance);
                return res.status(200).json({
                    success: true,
                    pricing_config: pricing,
                    summary: {
                        ...summary,
                        walletBalance,
                        pendingDays: Number(actor.pending_validity_days || 0),
                        approvalStatus: actor.validity_approval_status || 'NONE',
                        payment_method: 'Online Payment Gateway'
                    }
                });
            }

            case 'buy_validity': {
                const cid = actor.company_id || company_id;
                const pricing = await loadPricingRules(cid);
                const useWallet = Boolean(payload.use_coupon_wallet);
                const walletBalance = Number(actor.wallet_balance || 0);
                const calc = calculateValidityWithRules(payload.items || [], pricing, useWallet, walletBalance);
                if (calc.totalDays <= 0) {
                    return res.status(400).json({ success: false, message: 'কার্টে অন্তত একটি প্ল্যান যোগ করুন।' });
                }

                const gatewayInfo = await verifyPaymentForNextStep({
                    gatewayRef: payload.gateway_ref || payload.trx_id,
                    expectedAmount: calc.payableAmount,
                    companyId: cid,
                    compositeUserId: compUserId,
                    contextType: 'BUY_VALIDITY'
                });
                if (!gatewayInfo.verified) {
                    return res.status(400).json({ success: false, message: gatewayInfo.message || 'পেমেন্ট গেটওয়ে ভেরিফিকেশন ব্যর্থ হয়েছে।' });
                }

                let nextWalletBal = walletBalance;
                if (useWallet && calc.walletDeducted > 0) {
                    const { data: dedRes, error: wErr } = await supabaseServer.rpc('deduct_wallet_balance_atomic', {
                        p_account_id: actor.id,
                        p_deduct_amount: calc.walletDeducted
                    });
                    if (wErr) throw wErr;
                    const dedObj = Array.isArray(dedRes) ? dedRes[0] : dedRes;
                    if (!dedObj?.ok) {
                        return res.status(400).json({ success: false, message: dedObj?.message || 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।' });
                    }
                    nextWalletBal = roundMoney(dedObj.wallet_balance);
                }

                const { data: reqRow, error: reqErr } = await supabaseServer
                    .from('validity_extension_requests')
                    .insert({
                        account_id: actor.id,
                        company_id: actor.company_id ?? null,
                        user_id: actor.user_id ?? null,
                        composite_user_id: actor.composite_user_id ?? null,
                        days_requested: calc.totalDays,
                        base_total: calc.baseTotal,
                        discount_total: calc.discountTotal,
                        subtotal: calc.subtotal,
                        wallet_deducted: calc.walletDeducted,
                        payable_amount: calc.payableAmount,
                        use_coupon_wallet: useWallet,
                        trx_id: gatewayInfo.gateway_ref,
                        payment_method: gatewayInfo.payment_method || 'Online Payment Gateway',
                        status: 'Admin Approval'
                    })
                    .select()
                    .single();
                if (reqErr) throw reqErr;

                const nextPendingDays = Number(actor.pending_validity_days || 0) + calc.totalDays;
                await supabaseServer
                    .from('accounts_master')
                    .update({ pending_validity_days: nextPendingDays, validity_approval_status: 'Admin Approval' })
                    .eq('id', actor.id);

                return res.status(200).json({
                    success: true,
                    verified: true,
                    request: reqRow,
                    gateway: gatewayInfo,
                    awaiting_validity_approval: true,
                    open_validity_modal: true,
                    modal_type: 'approval_wait',
                    summary: {
                        ...calc,
                        walletBalance: nextWalletBal,
                        pendingDays: nextPendingDays,
                        approvalStatus: 'Admin Approval'
                    }
                });
            }

            case 'approve_validity_request': {
                const targetCid = resolveCompanyScope(actor, payload.company_id, company_id);
                const scopeCheck = assertAdminScope(actor, targetCid);
                if (!scopeCheck.ok) {
                    return res.status(scopeCheck.status).json({ success: false, message: scopeCheck.message });
                }
                const isSuper = actor.role === 'SuperAdmin';
                const requestId = toPositiveInt(payload.request_id);
                if (!requestId) return res.status(400).json({ success: false, message: 'Valid Request ID প্রয়োজন।' });

                const { data, error } = await supabaseServer.rpc('approve_validity_extension', {
                    p_request_id: requestId,
                    p_company_id: targetCid,
                    p_is_super_admin: isSuper
                });
                if (error) {
                    const fallbackRow = await applyValidityExtensionDirect(requestId, targetCid, isSuper);
                    return res.status(200).json({ success: true, approved: fallbackRow });
                }

                return res.status(200).json({ success: true, approved: Array.isArray(data) ? data[0] : data });
            }

            case 'balance_transfer': {
                const amount = roundMoney(Number(payload.amount || 0));
                const recipientId = String(payload.recipient_id || '').trim().replace(/[^a-zA-Z0-9_@.-]/g, '');
                if (!(amount > 0) || !recipientId) {
                    return res.status(400).json({ success: false, message: 'সঠিক প্রাপক এবং অ্যামাউন্ট দিন।' });
                }

                const { data: rpcResult, error: rpcErr } = await supabaseServer.rpc('transfer_wallet_balance', {
                    p_sender_composite_user_id: compUserId,
                    p_recipient_identifier: recipientId,
                    p_amount: amount,
                    p_same_company_only: true
                });

                if (rpcErr) throw rpcErr;

                const resultObj = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
                if (!resultObj?.ok) {
                    return res.status(400).json({
                        success: false,
                        message: resultObj?.message || 'ব্যালেন্স ট্রান্সফার সম্পন্ন করা যায়নি।'
                    });
                }

                return res.status(200).json({
                    success: true,
                    message: resultObj.message || 'সফলভাবে ব্যালেন্স ট্রান্সফার সম্পন্ন হয়েছে!',
                    data: resultObj
                });
            }

            case 'send_chat': {
                const message = sanitizeChatMessage(payload.message);
                const channel = sanitizeChatChannel(payload.channel);
                if (!message || message.length > MAX_CHAT_LENGTH) {
                    return res.status(400).json({
                        success: false,
                        message: `মেসেজ খালি রাখা যাবে না এবং সর্বোচ্চ ${MAX_CHAT_LENGTH} অক্ষরের মধ্যে হতে হবে।`
                    });
                }

                const { error } = await supabaseServer.from('forum_chat').insert([{
                    company_id: actor.company_id,
                    user_id: actor.user_id,
                    composite_user_id: compUserId,
                    sender_role: actor.role || 'User',
                    chat_channel: channel,
                    message
                }]);
                if (error) throw error;

                return res.status(200).json({ success: true, message: 'Message dispatched.' });
            }

            default:
                return res.status(400).json({ success: false, message: 'Invalid action command.' });
        }
    } catch (error) {
        console.error('[PROXY ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Internal server error.' });
    }
}
