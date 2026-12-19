import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { sendNewLicenseEmail, sendNewLotEmail } from './email-sender.js';

// ---------------------------------------------------------------------------
// Config & Clients
// ---------------------------------------------------------------------------

const supabaseUrl = process.env.SIGMAPHD_URL || process.env.SUPABASE_URL;
const supabaseServiceKey =
    process.env.SIGMAPHD_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();

if (!supabaseUrl || !supabaseServiceKey) {
    console.error('[ROOT-PROXY CONFIG CRITICAL]: Missing database URL or service role key.');
}
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    console.error('[ROOT-PROXY SECURITY CRITICAL]: SESSION_SECRET is missing or shorter than 32 characters.');
}

const supabaseServer = createClient(supabaseUrl || '', supabaseServiceKey || '', {
    auth: { persistSession: false, autoRefreshToken: false }
});

const RATE_PER_MONTH = 100;
const DEFAULT_SINGLE_ID_PRICE = 100;
const ALLOW_MEMORY_RATE_LIMIT_FALLBACK =
    String(process.env.ALLOW_MEMORY_RATE_LIMIT_FALLBACK || 'true').toLowerCase() === 'true';

const ORDER_TYPE_OPTIONS = [
    { value: 'single', label: 'New License' },
    { value: 'lot', label: 'Buy Lot' },
    { value: 'validity', label: 'Buy Validity' }
];

const ORDER_TYPE_LABELS = {
    single: 'New License',
    lot: 'Buy Lot',
    validity: 'Buy Validity'
};

const rateLimitStore = new Map();

// ---------------------------------------------------------------------------
// Rate Limiting & Idempotency
// ---------------------------------------------------------------------------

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
    const { error } = await supabaseServer.from('idempotency_keys').insert([
        {
            idempotency_key: key,
            company_id: String(companyId || '101'),
            actor_id: String(actorId || 'anonymous'),
            action_name: String(actionName || '')
        }
    ]);
    if (error && error.code === '23505') return { ok: true, duplicate: true };
    if (error) {
        console.error('[IDEMPOTENCY DB ERROR]:', error);
        return { ok: false, status: 503, message: 'Idempotency storage unavailable. Run database migration.' };
    }
    return { ok: true, duplicate: false };
}

async function releaseIdempotencyKey(key) {
    if (!key) return;
    try {
        await supabaseServer.from('idempotency_keys').delete().eq('idempotency_key', key);
    } catch (err) {
        console.warn('[IDEMPOTENCY RELEASE WARN]:', err?.message || err);
    }
}

// ---------------------------------------------------------------------------
// Auth & Session Helpers
// ---------------------------------------------------------------------------

function getClientIp(req) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
}

function isAdminRole(role) {
    return ['Admin', 'SuperAdmin'].includes(String(role || ''));
}

function resolveCompanyScope(actor, requestedCompanyId, fallbackCompanyId = '101') {
    const actorCid = String(actor?.company_id || '').trim();
    const reqCid = String(requestedCompanyId || '').trim();
    const fbCid = String(fallbackCompanyId || '101').trim() || '101';
    if (actor?.role === 'SuperAdmin') return reqCid || actorCid || fbCid;
    return actorCid || reqCid || fbCid;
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
    } catch (_) {
        return null;
    }
}

function toSafeNumber(val, fallback = 0) {
    const num = Number(val);
    return Number.isFinite(num) ? num : fallback;
}

function roundMoney(val) {
    return Number(toSafeNumber(val, 0).toFixed(2));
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
    const approvalStatus = awaitingApproval ? 'Admin Approval' : rawApproval || 'NONE';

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

// ---------------------------------------------------------------------------
// Credentials, Formatting & Inbox Reference
// ---------------------------------------------------------------------------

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

function normalizePhoneDigits(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('880') && digits.length > 10) return digits.slice(3);
    if (digits.startsWith('0') && digits.length === 11) return digits.slice(1);
    return digits;
}

function normalizeOrderKind(payload = {}) {
    const raw = String(
        payload.order_kind ||
            payload.order_type ||
            payload.request_type ||
            payload.context_type ||
            payload.flow ||
            ''
    )
        .trim()
        .toLowerCase();

    if (['single', 'new license', 'license', 'new_license', 'mfs_new_license', 'single_license'].includes(raw)) {
        return 'single';
    }
    if (['lot', 'buy lot', 'buy_lot', 'bulk_lot'].includes(raw)) return 'lot';
    if (['validity', 'buy validity', 'extension', 'buy_validity', 'validity_extension'].includes(raw)) {
        return 'validity';
    }
    return '';
}

function getOrderTypeLabel(orderKind = 'single') {
    const key = String(orderKind || 'single').trim().toLowerCase();
    return ORDER_TYPE_LABELS[key] || 'New License';
}

function computeFixedCouponCode(userId, fallbackMobile = '') {
    const digits = String(fallbackMobile ?? '').replace(/\D/g, '').slice(-4);
    if (digits.length === 4) return `SIGMA_${digits}`;
    const cleanUid = String(userId ?? '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 24);
    if (cleanUid) {
        return cleanUid.startsWith('SIGMA_') || cleanUid.startsWith('SIGMA-') ? cleanUid : `SIGMA_${cleanUid}`;
    }
    return 'SIGMA_0000';
}

function hashPassword(plainPassword) {
    const plain = String(plainPassword ?? '');
    if (!plain) throw new Error('Password cannot be empty.');
    const salt = crypto.randomBytes(16).toString('hex');
    const derivedHex = crypto.scryptSync(plain, salt, 64).toString('hex');
    return `scrypt:${salt}:${derivedHex}`;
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

function generateStrongPassword8(length = 8) {
    const targetLength = Math.min(36, Math.max(8, Number(length) || 8));
    const pools = [
        'ABCDEFGHJKLMNPQRSTUVWXYZ',
        'abcdefghijkmnopqrstuvwxyz',
        '23456789',
        '@#$%&*!?'
    ];
    const allChars = pools.join('');
    const used = new Set();
    const chars = [];

    const pickUnique = (pool) => {
        const available = [...pool].filter((ch) => !used.has(ch));
        if (!available.length) return null;
        const chosen = available[crypto.randomInt(0, available.length)];
        used.add(chosen);
        return chosen;
    };

    for (const group of pools) {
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

function resolveVerifiedEmail(primaryEmail, fallbackEmail = '') {
    const cleanPrimary = String(primaryEmail || '').trim();
    if (cleanPrimary && isValidEmailFormat(cleanPrimary)) return cleanPrimary;
    const cleanFallback = String(fallbackEmail || '').trim();
    if (cleanFallback && isValidEmailFormat(cleanFallback)) return cleanFallback;
    return '';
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

async function recordSmsInboxReference({
    companyId,
    compositeUserId = null,
    txnId,
    orderKind = 'single',
    senderAccount = null,
    receiverAccount = null,
    amount = 0,
    expectedAmount = null,
    outgoingSms = null,
    paymentDatetime = null,
    ingestedBy = 'root-proxy.js',
    notes = null
}) {
    const cleanTxn = String(txnId || '').trim().toUpperCase();
    if (!cleanTxn) return;

    const normalizedKind = ['single', 'lot', 'validity'].includes(String(orderKind || '').toLowerCase())
        ? String(orderKind).toLowerCase()
        : 'single';
    const orderTypeLabel = getOrderTypeLabel(normalizedKind);

    const { error } = await supabaseServer
        .from('mobile_banking_sms_inbox')
        .upsert(
            [
                {
                    company_id: String(companyId || '101'),
                    composite_user_id: compositeUserId,
                    txn_id: cleanTxn,
                    order_type: orderTypeLabel,
                    sender_account: senderAccount,
                    receiver_account: receiverAccount,
                    amount: roundMoney(amount),
                    expected_amount: expectedAmount != null ? roundMoney(expectedAmount) : null,
                    outgoing_sms: outgoingSms,
                    payment_datetime: paymentDatetime,
                    sms_datetime_raw: paymentDatetime,
                    status: 'wait_for_admin_approval',
                    ingested_by: ingestedBy,
                    notes: notes || orderTypeLabel,
                    updated_at: new Date().toISOString()
                }
            ],
            { onConflict: 'company_id,txn_id' }
        );

    if (error) {
        console.warn('[SMS INBOX REF WARN]:', error.message || error);
    }
}

// ---------------------------------------------------------------------------
// Pricing Rules & Wallet Deduction / Rollback
// ---------------------------------------------------------------------------

async function loadPricingRules(companyId = '101') {
    const cid = String(companyId || '101').trim() || '101';
    const { data, error } = await supabaseServer
        .from('pricing_rules')
        .select('*')
        .eq('company_id', cid)
        .order('target_value', { ascending: true });
    if (error || !Array.isArray(data)) {
        return { vatPct: 0, calcMode: 'NONE', validityRules: [], lotRules: [], singleRule: null };
    }

    const active = data.filter((r) => isTruthyActive(r.is_active));
    const mapRule = (r) => ({
        ...r,
        target_value: Math.max(0, toSafeNumber(r.target_value, 0)),
        rate_pct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))),
        base_amount: Math.max(0, toSafeNumber(r.base_amount, 0))
    });

    const validityRules = active
        .filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'VALIDITY')
        .map(mapRule)
        .sort((a, b) => a.target_value - b.target_value);

    const lotRules = active
        .filter((r) => String(r.rule_type || '').trim().toUpperCase() === 'LOT')
        .map(mapRule)
        .sort((a, b) => b.target_value - a.target_value);

    const rawSingle = active.find((r) => String(r.rule_type || '').trim().toUpperCase() === 'SINGLE') || null;
    return {
        vatPct: 0,
        calcMode: 'NONE',
        validityRules,
        lotRules,
        singleRule: rawSingle ? mapRule(rawSingle) : null
    };
}

function calculateValidityWithRules(cartItems = [], pricing = {}) {
    const ruleMap = new Map();
    for (const r of pricing.validityRules || []) {
        const key = Math.max(0, parseInt(r.target_value, 10) || 0);
        if (key > 0) {
            ruleMap.set(key, {
                discountPct: Math.min(100, Math.max(0, toSafeNumber(r.rate_pct, 0))),
                baseAmount: Math.max(0, toSafeNumber(r.base_amount, 0)),
                label: String(r.label || '').trim()
            });
        }
    }

    let totalDays = 0;
    const items = (Array.isArray(cartItems) ? cartItems : []).map((item) => {
        const rawDays = parseInt(item?.days, 10);
        const months = Math.max(1, parseInt(item?.months, 10) || 1);
        const qty = Math.min(100, Math.max(1, parseInt(item?.qty, 10) || 1));
        const unitDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : months * 30;
        const days = unitDays * qty;
        const matchedRule = ruleMap.get(unitDays) || ruleMap.get(months * 30) || ruleMap.get(days) || null;
        totalDays += days;
        return {
            months: Math.max(1, Math.round(unitDays / 30)),
            qty,
            days,
            label: matchedRule?.label || `${unitDays} Days`
        };
    });
    return { items, totalDays, paymentRequired: false };
}

function calculateLotWithRules(quantity = 10, pricing = {}) {
    const parsedQty = parseInt(quantity, 10);
    const qty = Math.min(2000, Math.max(1, Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1));
    const sortedSlabs = [...(pricing.lotRules || [])].sort(
        (a, b) => toSafeNumber(b.target_value, 0) - toSafeNumber(a.target_value, 0)
    );
    const matchedSlab = sortedSlabs.find((s) => qty >= toSafeNumber(s.target_value, 0)) || null;
    const unitPrice = roundMoney(matchedSlab?.base_amount > 0 ? matchedSlab.base_amount : RATE_PER_MONTH);
    return { quantity: qty, unitPrice, paymentRequired: false };
}

function calculateSingleIdWithRules(pricing = {}) {
    const singleRule = pricing.singleRule || null;
    const unitPrice = roundMoney(singleRule?.base_amount > 0 ? singleRule.base_amount : DEFAULT_SINGLE_ID_PRICE);
    return { quantity: 1, unitPrice, paymentRequired: false };
}

async function deductWalletBalanceAtomic({
    companyId,
    compositeUserId,
    amount,
    orderType,
    referenceId
}) {
    const debitAmount = roundMoney(amount);
    if (debitAmount <= 0) {
        return { ok: true, skipped: true, debitedAmount: 0, previousBalance: null, newBalance: null };
    }

    try {
        const { data, error } = await supabaseServer.rpc('deduct_wallet_balance_atomic', {
            p_company_id: String(companyId || '101'),
            p_composite_user_id: String(compositeUserId),
            p_amount: debitAmount,
            p_order_type: String(orderType || ''),
            p_reference_id: String(referenceId || '')
        });
        if (!error && data) {
            const row = Array.isArray(data) ? data[0] : data;
            if (row && row.ok === false) {
                return { ok: false, message: row.message || 'ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।' };
            }
            if (row && (row.ok === true || typeof row.new_balance !== 'undefined')) {
                return {
                    ok: true,
                    debitedAmount: debitAmount,
                    previousBalance: row.previous_balance ?? null,
                    newBalance: roundMoney(row.new_balance ?? 0)
                };
            }
        }
    } catch (_) {
        // Fallback to conditional update below
    }

    const { data: acc, error: fetchErr } = await supabaseServer
        .from('accounts_master')
        .select('id, wallet_balance')
        .eq('company_id', String(companyId || '101'))
        .eq('composite_user_id', String(compositeUserId))
        .single();

    if (fetchErr || !acc) {
        return { ok: false, message: 'ওয়ালেট অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।' };
    }

    const currentBalance = roundMoney(acc.wallet_balance);
    if (currentBalance < debitAmount) {
        return {
            ok: false,
            message: `ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই (প্রয়োজন: ${debitAmount}, আছে: ${currentBalance})।`
        };
    }

    const nextBalance = roundMoney(currentBalance - debitAmount);
    const { data: updated, error: updErr } = await supabaseServer
        .from('accounts_master')
        .update({ wallet_balance: nextBalance })
        .eq('id', acc.id)
        .eq('wallet_balance', acc.wallet_balance)
        .select('wallet_balance')
        .single();

    if (updErr || !updated) {
        return { ok: false, message: 'ওয়ালেট ব্যালেন্স আপডেট কনফ্লিক্ট হয়েছে। আবার চেষ্টা করুন।' };
    }

    return {
        ok: true,
        debitedAmount: debitAmount,
        previousBalance: currentBalance,
        newBalance: roundMoney(updated.wallet_balance)
    };
}

async function refundWalletBalanceAtomic({
    companyId,
    compositeUserId,
    amount,
    orderType,
    referenceId
}) {
    const refundAmount = roundMoney(amount);
    if (refundAmount <= 0 || !compositeUserId) return false;

    try {
        const { data, error } = await supabaseServer.rpc('refund_wallet_balance_atomic', {
            p_company_id: String(companyId || '101'),
            p_composite_user_id: String(compositeUserId),
            p_amount: refundAmount,
            p_order_type: String(orderType || ''),
            p_reference_id: String(referenceId || '')
        });
        if (!error && data) {
            const row = Array.isArray(data) ? data[0] : data;
            if (row && row.ok === true) return true;
        }
    } catch (_) {
        // Fallback to direct restore below
    }

    try {
        const { data: acc } = await supabaseServer
            .from('accounts_master')
            .select('id, wallet_balance')
            .eq('company_id', String(companyId || '101'))
            .eq('composite_user_id', String(compositeUserId))
            .single();
        if (!acc) return false;

        const restored = roundMoney(toSafeNumber(acc.wallet_balance, 0) + refundAmount);
        const { error } = await supabaseServer
            .from('accounts_master')
            .update({ wallet_balance: restored })
            .eq('id', acc.id);
        return !error;
    } catch (err) {
        console.error('[WALLET ROLLBACK ERROR]:', err);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Action Handlers
// ---------------------------------------------------------------------------

async function handleSubmitPaymentSms(req, body, srcPayload, actor, fallbackCompanyId) {
    const cid = resolveCompanyScope(actor, srcPayload.company_id, fallbackCompanyId);
    const orderKind = normalizeOrderKind(srcPayload) || 'single';
    const orderTypeLabel = getOrderTypeLabel(orderKind);

    const txnId = String(srcPayload.txn_id || srcPayload.trx_id || '').trim().toUpperCase();
    const senderAccount = normalizePhoneDigits(srcPayload.sender_mobile || srcPayload.sender_account || '') || null;
    const receiverAccount = normalizePhoneDigits(srcPayload.receiver_account || '') || null;
    const amount = roundMoney(srcPayload.amount ?? srcPayload.expected_amount ?? 0);
    const outgoingSms = String(srcPayload.outgoing_sms || srcPayload.sms_text || '').trim() || null;
    const paymentDatetime = String(srcPayload.payment_datetime || '').trim() || null;

    if (!txnId) {
        return { status: 400, body: { success: false, message: 'TxnID / TrxID আবশ্যক।' } };
    }

    const compositeUserId = actor?.composite_user_id || null;

    await recordSmsInboxReference({
        companyId: cid,
        compositeUserId,
        txnId,
        orderKind,
        senderAccount,
        receiverAccount,
        amount,
        expectedAmount: amount,
        outgoingSms,
        paymentDatetime,
        ingestedBy: 'submit_payment_sms',
        notes: `${orderTypeLabel} | channel=${srcPayload.mfs_channel || 'Nagad'}`
    });

    const { data, error } = await supabaseServer
        .from('mobile_banking_sms_inbox')
        .select('id, company_id, txn_id, order_type, amount, status')
        .eq('company_id', String(cid || '101'))
        .eq('txn_id', txnId)
        .single();

    if (error || !data) {
        return {
            status: 400,
            body: { success: false, message: error?.message || 'SMS Inbox সংরক্ষণ ব্যর্থ হয়েছে।' }
        };
    }

    return {
        status: 200,
        body: {
            success: true,
            backend_cross_check: 'MATCHED',
            order_type: orderTypeLabel,
            message: 'SMS Inbox-এ রেকর্ড হয়েছে; অ্যাডমিন অনুমোদনের অপেক্ষায় আছে।',
            data
        }
    };
}

async function handlePreviewLot(actor, srcPayload, fallbackCompanyId) {
    const cid = actor.company_id || fallbackCompanyId;
    const pricing = await loadPricingRules(cid);
    const summary = calculateLotWithRules(srcPayload.quantity, pricing);
    return {
        status: 200,
        body: {
            success: true,
            order_type: 'Buy Lot',
            order_type_options: ORDER_TYPE_OPTIONS,
            pricing_config: pricing,
            summary
        }
    };
}

async function handleBuyLot(req, body, srcPayload, actor, fallbackCompanyId) {
    const cid = actor.company_id || fallbackCompanyId;
    const compUserId = actor.composite_user_id;
    const idemKey = getIdempotencyKey(req, body, srcPayload);
    const idem = await acquireIdempotencyKey(idemKey, cid, compUserId, 'buy_lot');
    if (!idem.ok) return { status: idem.status || 400, body: { success: false, message: idem.message } };
    if (idem.duplicate) {
        return { status: 409, body: { success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' } };
    }

    const qty = Math.min(2000, Math.max(1, parseInt(srcPayload.quantity, 10) || 1));
    const lotId = String(srcPayload.lot_id || '').trim();
    if (!lotId) {
        await releaseIdempotencyKey(idemKey);
        return { status: 400, body: { success: false, message: 'Lot ID প্রয়োজন।' } };
    }

    const pricing = await loadPricingRules(cid);
    const lotCalc = calculateLotWithRules(qty, pricing);
    const totalAmount = roundMoney(lotCalc.quantity * lotCalc.unitPrice);

    let walletDebited = false;
    let insertedUserIds = [];

    try {
        const debitRes = await deductWalletBalanceAtomic({
            companyId: cid,
            compositeUserId: compUserId,
            amount: totalAmount,
            orderType: 'Buy Lot',
            referenceId: lotId
        });
        if (!debitRes.ok) {
            await releaseIdempotencyKey(idemKey);
            return { status: 400, body: { success: false, message: debitRes.message } };
        }
        walletDebited = !debitRes.skipped;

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
                request_type: 'Buy Lot',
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

        const { data: insertedRows, error } = await supabaseServer
            .from('accounts_master')
            .insert(rows)
            .select('id, company_id, user_id, user_name, coupon_code, role, status, request_type, lot_id, owner_id, upline_id, wallet_balance, validity_days');
        if (error) throw error;

        const finalSubAccounts = insertedRows || [];
        insertedUserIds = finalSubAccounts.map((r) => r.user_id);

        await recordSmsInboxReference({
            companyId: cid,
            compositeUserId: compUserId,
            txnId: idemKey || lotId,
            orderKind: 'lot',
            receiverAccount: compUserId || null,
            amount: totalAmount,
            expectedAmount: totalAmount,
            ingestedBy: 'buy_lot',
            notes: `Buy Lot | lot_id=${lotId}, qty=${finalSubAccounts.length}, amount=${totalAmount}`
        });

        const buyerMail = resolveVerifiedEmail(actor.buyer_email, srcPayload.buyer_email);
        await safeSendEmail(
            sendNewLotEmail,
            { toEmail: buyerMail, lotId, subAccounts: plainCredentials.map((cred) => ({ ...cred, lot_id: lotId })) },
            'buy_lot'
        );

        return {
            status: 200,
            body: {
                success: true,
                order_type: 'Buy Lot',
                message: 'Buy Lot submitted for admin approval.',
                wallet_deducted: walletDebited,
                debited_amount: totalAmount,
                wallet_balance: debitRes.newBalance,
                created_count: finalSubAccounts.length,
                data: finalSubAccounts
            }
        };
    } catch (txErr) {
        if (insertedUserIds.length > 0) {
            await supabaseServer
                .from('accounts_master')
                .delete()
                .eq('company_id', cid)
                .eq('lot_id', lotId)
                .in('user_id', insertedUserIds);
        }
        const rolledBack = walletDebited
            ? await refundWalletBalanceAtomic({
                  companyId: cid,
                  compositeUserId: compUserId,
                  amount: totalAmount,
                  orderType: 'Buy Lot',
                  referenceId: lotId
              })
            : false;
        await releaseIdempotencyKey(idemKey);

        return {
            status: 400,
            body: {
                success: false,
                rollback_applied: rolledBack,
                message: txErr?.message || 'Buy Lot তৈরি ব্যর্থ হয়েছে; ওয়ালেট রোলব্যাক করা হয়েছে।'
            }
        };
    }
}

async function handlePreviewSingleLicense(fallbackCompanyId) {
    const cid = String(fallbackCompanyId || '101');
    const pricing = await loadPricingRules(cid);
    const summary = calculateSingleIdWithRules(pricing);
    return {
        status: 200,
        body: {
            success: true,
            order_type: 'New License',
            order_type_options: ORDER_TYPE_OPTIONS,
            pricing_config: pricing,
            summary
        }
    };
}

async function handleRegisterNewLicense(req, body, srcPayload, actor, fallbackCompanyId) {
    const name = String(srcPayload.name || '').trim();
    const mobile = String(srcPayload.mobile || '').trim();
    const email = String(srcPayload.email || '').trim();
    if (!name || !isValidPhoneFormat(mobile) || (email && !isValidEmailFormat(email))) {
        return { status: 400, body: { success: false, message: 'নাম, মোবাইল এবং ইমেইল সঠিকভাবে দিন।' } };
    }

    const cid = resolveCompanyScope(actor, srcPayload.company_id, fallbackCompanyId);
    const idemKey = getIdempotencyKey(req, body, srcPayload);
    const idem = await acquireIdempotencyKey(
        idemKey,
        cid,
        `new_license:${normalizePhoneDigits(mobile)}`,
        'register_new_license'
    );
    if (!idem.ok) return { status: idem.status || 400, body: { success: false, message: idem.message } };
    if (idem.duplicate) {
        return { status: 409, body: { success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' } };
    }

    const validityDays = 30;
    const generatedUserId = `user_${Date.now().toString().slice(-4)}_${crypto.randomInt(100, 999)}`;
    const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
    const requestedPw = String(srcPayload.password || srcPayload.initial_password || '').trim();
    const generatedPassword = isStrongPassword8(requestedPw) ? requestedPw : generateStrongPassword8(8);

    try {
        const { data: rpcData, error: rpcErr } = await supabaseServer.rpc('activate_new_license_direct', {
            p_company_id: cid,
            p_user_id: generatedUserId,
            p_user_name: generatedUserName,
            p_hashed_password: hashPassword(generatedPassword),
            p_buyer_name: name,
            p_buyer_mobile: mobile,
            p_buyer_email: email || null,
            p_validity_days: validityDays
        });
        if (rpcErr) throw rpcErr;

        const activated = Array.isArray(rpcData) ? rpcData[0] : rpcData;
        const compositeUserId = activated?.composite_user_id || `${cid}:${generatedUserId}`;

        await recordSmsInboxReference({
            companyId: cid,
            compositeUserId,
            txnId: idemKey || generatedUserId,
            orderKind: 'single',
            senderAccount: normalizePhoneDigits(mobile) || null,
            ingestedBy: 'register_new_license',
            notes: `New License | user_name=${activated?.user_name || generatedUserName}`
        });

        const verifiedNewRecipient = resolveVerifiedEmail(email);
        const emailSent = await safeSendEmail(
            sendNewLicenseEmail,
            {
                toEmail: verifiedNewRecipient,
                buyerName: name,
                userName: activated?.user_name || generatedUserName,
                password: generatedPassword
            },
            'register_new_license'
        );

        return {
            status: 200,
            body: {
                success: true,
                order_type: 'New License',
                auto_activated: true,
                email_sent: emailSent,
                message: emailSent
                    ? 'New License অ্যাক্টিভ হয়েছে এবং ইমেইলে আইডি-পাসওয়ার্ড পাঠানো হয়েছে।'
                    : 'New License অ্যাক্টিভ হয়েছে।',
                data: activated,
                processed_account: {
                    user_id: activated?.user_id || generatedUserId,
                    user_name: activated?.user_name || generatedUserName,
                    coupon_code: activated?.coupon_code || computeFixedCouponCode(generatedUserId, mobile),
                    status: activated?.status || 'Active',
                    validity_expires_at: activated?.validity_expires_at || null,
                    request_type: 'New License'
                }
            }
        };
    } catch (txErr) {
        await releaseIdempotencyKey(idemKey);
        return {
            status: 400,
            body: { success: false, message: txErr?.message || 'New License অ্যাক্টিভেশন ব্যর্থ হয়েছে।' }
        };
    }
}

async function handlePreviewValidityCart(actor, srcPayload, fallbackCompanyId) {
    const cid = actor.company_id || fallbackCompanyId;
    const pricing = await loadPricingRules(cid);
    const summary = calculateValidityWithRules(srcPayload.items || [], pricing);
    return {
        status: 200,
        body: {
            success: true,
            order_type: 'Buy Validity',
            order_type_options: ORDER_TYPE_OPTIONS,
            pricing_config: pricing,
            summary: {
                ...summary,
                pendingDays: Number(actor.pending_validity_days || 0),
                approvalStatus: actor.validity_approval_status || 'NONE'
            }
        }
    };
}

async function handleBuyValidity(req, body, srcPayload, actor, fallbackCompanyId) {
    const cid = actor.company_id || fallbackCompanyId;
    const compUserId = actor.composite_user_id;
    const idemKey = getIdempotencyKey(req, body, srcPayload);
    const idem = await acquireIdempotencyKey(idemKey, cid, compUserId, 'buy_validity');
    if (!idem.ok) return { status: idem.status || 400, body: { success: false, message: idem.message } };
    if (idem.duplicate) {
        return { status: 409, body: { success: false, duplicate: true, message: 'এই অনুরোধটি ইতিমধ্যে প্রসেস হয়েছে।' } };
    }

    const pricing = await loadPricingRules(cid);
    const calc = calculateValidityWithRules(srcPayload.items || [], pricing);
    if (calc.totalDays <= 0) {
        await releaseIdempotencyKey(idemKey);
        return { status: 400, body: { success: false, message: 'কার্টে অন্তত একটি প্ল্যান যোগ করুন।' } };
    }

    const totalAmount = roundMoney((calc.totalDays / 30) * RATE_PER_MONTH);
    const prevPendingDays = Number(actor.pending_validity_days || 0);
    const prevApprovalStatus = actor.validity_approval_status || 'NONE';

    let walletDebited = false;
    let createdRequestId = null;

    try {
        const debitRes = await deductWalletBalanceAtomic({
            companyId: cid,
            compositeUserId: compUserId,
            amount: totalAmount,
            orderType: 'Buy Validity',
            referenceId: idemKey || `VAL_${compUserId}`
        });
        if (!debitRes.ok) {
            await releaseIdempotencyKey(idemKey);
            return { status: 400, body: { success: false, message: debitRes.message } };
        }
        walletDebited = !debitRes.skipped;

        const { data: reqRow, error: reqErr } = await supabaseServer
            .from('validity_extension_requests')
            .insert({
                account_id: actor.id,
                company_id: Number(actor.company_id) || null,
                user_id: actor.user_id ?? null,
                composite_user_id: actor.composite_user_id ?? null,
                days_requested: calc.totalDays,
                status: 'Admin Approval'
            })
            .select()
            .single();
        if (reqErr) throw reqErr;
        createdRequestId = reqRow.id;

        const nextPendingDays = prevPendingDays + calc.totalDays;
        const { error: accErr } = await supabaseServer
            .from('accounts_master')
            .update({ pending_validity_days: nextPendingDays, validity_approval_status: 'Admin Approval' })
            .eq('id', actor.id);
        if (accErr) throw accErr;

        await recordSmsInboxReference({
            companyId: cid,
            compositeUserId: compUserId,
            txnId: idemKey || `VAL_${reqRow.id}`,
            orderKind: 'validity',
            receiverAccount: compUserId || null,
            amount: totalAmount,
            expectedAmount: totalAmount,
            ingestedBy: 'buy_validity',
            notes: `Buy Validity | validity_request_id=${reqRow.id}, days=${calc.totalDays}, amount=${totalAmount}`
        });

        return {
            status: 200,
            body: {
                success: true,
                order_type: 'Buy Validity',
                wallet_deducted: walletDebited,
                debited_amount: totalAmount,
                wallet_balance: debitRes.newBalance,
                request: reqRow,
                awaiting_validity_approval: true,
                open_validity_modal: true,
                modal_type: 'approval_wait',
                summary: { ...calc, pendingDays: nextPendingDays, approvalStatus: 'Admin Approval' }
            }
        };
    } catch (txErr) {
        if (createdRequestId != null) {
            await supabaseServer.from('validity_extension_requests').delete().eq('id', createdRequestId);
        }
        await supabaseServer
            .from('accounts_master')
            .update({ pending_validity_days: prevPendingDays, validity_approval_status: prevApprovalStatus })
            .eq('id', actor.id);

        const rolledBack = walletDebited
            ? await refundWalletBalanceAtomic({
                  companyId: cid,
                  compositeUserId: compUserId,
                  amount: totalAmount,
                  orderType: 'Buy Validity',
                  referenceId: idemKey || `VAL_${createdRequestId || compUserId}`
              })
            : false;

        await releaseIdempotencyKey(idemKey);
        return {
            status: 400,
            body: {
                success: false,
                rollback_applied: rolledBack,
                message: txErr?.message || 'Buy Validity ব্যর্থ হয়েছে; ওয়ালেট রোলব্যাক করা হয়েছে।'
            }
        };
    }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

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
        const srcPayload = payload && Object.keys(payload).length > 0 ? payload : body;

        const publicActions = [
            'auth_login',
            'authenticate_user',
            'register_new_license',
            'preview_single_license',
            'recover_password'
        ];
        const validityAllowedActions = [
            'open_extend_validity_modal',
            'get_extend_validity_cart',
            'preview_validity_cart',
            'buy_validity'
        ];

        const orderKind = normalizeOrderKind(srcPayload);
        const isPublicSingleFlow = action === 'submit_payment_sms' && orderKind === 'single';

        let authCtx = null;
        if (!publicActions.includes(action) && !isPublicSingleFlow) {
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

        if (publicActions.includes(action) || isPublicSingleFlow) {
            const ip = getClientIp(req);
            const maxReq = action === 'preview_single_license' ? 30 : 15;
            const isAdminSyncBypass =
                Boolean(srcPayload?.admin_sync) &&
                isAdminRole(actor?.role) &&
                req.headers?.['x-sigma-admin-sync'] === '1';
            const rl = await checkRateLimit(`${action}:${ip}`, maxReq, 60 * 1000, isAdminSyncBypass);
            if (!rl.allowed) {
                return res.status(429).json({
                    success: false,
                    message: `অতিরিক্ত রিকোয়েস্ট পাঠানো হয়েছে। ${rl.retryAfterSec} সেকেন্ড পর আবার চেষ্টা করুন।`
                });
            }
        }

        let result;
        switch (action) {
            case 'submit_payment_sms':
                result = await handleSubmitPaymentSms(req, body, srcPayload, actor, company_id);
                break;
            case 'preview_lot_purchase':
                result = await handlePreviewLot(actor, srcPayload, company_id);
                break;
            case 'buy_lot':
                result = await handleBuyLot(req, body, srcPayload, actor, company_id);
                break;
            case 'preview_single_license':
                result = await handlePreviewSingleLicense(company_id);
                break;
            case 'register_new_license':
                result = await handleRegisterNewLicense(req, body, srcPayload, actor, company_id);
                break;
            case 'preview_validity_cart':
                result = await handlePreviewValidityCart(actor, srcPayload, company_id);
                break;
            case 'buy_validity':
                result = await handleBuyValidity(req, body, srcPayload, actor, company_id);
                break;
            default:
                result = { status: 400, body: { success: false, message: 'Invalid action command.' } };
        }

        return res.status(result.status).json(result.body);
    } catch (error) {
        console.error('[ROOT-PROXY ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Internal server error.' });
    }
}
