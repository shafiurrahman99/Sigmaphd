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
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SIGMAPHD_SERVICE_ROLE_KEY;
const SESSION_SECRET = String(process.env.SESSION_SECRET || process.env.SIGMA_SESSION_SECRET || '').trim();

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
                return { allowed: row.allowed, retryAfterSec: Number(row.retry_after_sec || 0) };
            }
        }
    } catch (err) {
        console.warn('[RATE LIMIT WARNING]:', err?.message || err);
    }
    if (ALLOW_MEMORY_RATE_LIMIT_FALLBACK || process.env.NODE_ENV !== 'production') {
        return checkMemoryRateLimit(key, maxRequests, windowMs);
    }
    return { allowed: false, retryAfterSec: 15 };
}

function getClientIp(req) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
}

function normalizeTxnId(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').trim().slice(0, 40);
}

function sanitizeCompanyId(raw) {
    const clean = String(raw || '101').replace(/[^0-9]/g, '').slice(0, 10);
    return clean || '101';
}

function sanitizeCompositeUserId(raw) {
    return String(raw || '').replace(/[^a-zA-Z0-9_.:@-]/g, '').trim().slice(0, 80);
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

function isValidEmailFormat(email) {
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(email ?? '').trim());
}

function isValidPhoneFormat(phone) {
    return /^[0-9+\-\s]{7,20}$/.test(String(phone ?? '').trim());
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
    return cleanUid ? (cleanUid.startsWith('SIGMA_') ? cleanUid : `SIGMA_${cleanUid}`) : 'SIGMA_0000';
}

function generateStrongPassword8(length = 8) {
    const targetLength = Math.min(36, Math.max(8, Number(length) || 8));
    const groups = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '@#$%&*!?'];
    const all = groups.join('');
    const used = new Set();
    const chars = [];
    const pick = (pool) => {
        const avail = [...pool].filter((c) => !used.has(c));
        if (!avail.length) return null;
        const ch = avail[crypto.randomInt(0, avail.length)];
        used.add(ch);
        return ch;
    };
    for (const g of groups) {
        const c = pick(g);
        if (c) chars.push(c);
    }
    while (chars.length < targetLength) {
        const c = pick(all);
        if (!c) break;
        chars.push(c);
    }
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.slice(0, targetLength).join('');
}

function signSessionToken(payloadObj) {
    const data = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [data, sig] = token.split('.');
    if (!data || !sig) return null;
    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
        return parsed;
    } catch {
        return null;
    }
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

async function checkAndStoreIdempotency(key, action, companyId) {
    if (!key) return { duplicate: false };
    const cleanKey = String(key).slice(0, 120);
    const { data: existing } = await supabaseServer
        .from('idempotency_keys')
        .select('idempotency_key')
        .eq('idempotency_key', cleanKey)
        .maybeSingle();
    if (existing) return { duplicate: true };

    const { error } = await supabaseServer.from('idempotency_keys').insert([{
        idempotency_key: cleanKey,
        action,
        company_id: Number(companyId) || 101,
        status: 'completed'
    }]);
    if (error && String(error.code) === '23505') {
        return { duplicate: true };
    }
    if (error) throw error;
    return { duplicate: false };
}

function getValidityExpiryMs(accountRow = {}) {
    if (accountRow.validity_expires_at) {
        const ts = new Date(accountRow.validity_expires_at).getTime();
        if (!Number.isNaN(ts)) return ts;
    }
    if (accountRow.activated_at) {
        const baseTs = new Date(accountRow.activated_at).getTime();
        const days = toSafeNumber(accountRow.validity_days, 0);
        if (!Number.isNaN(baseTs) && days > 0) return baseTs + days * 86400000;
    }
    return 0;
}

function getValidityStateMeta(accountRow = {}) {
    const expiryMs = getValidityExpiryMs(accountRow);
    const isExpired = !expiryMs || Date.now() >= expiryMs;
    const pendingDays = Math.max(0, toSafeNumber(accountRow.pending_validity_days, 0));
    const awaitingApproval = String(accountRow.validity_approval_status || '').trim() === 'Admin Approval' || pendingDays > 0;
    return {
        expiryMs,
        validityExpiresAt: expiryMs > 0 ? new Date(expiryMs).toISOString() : null,
        isExpired,
        pendingDays,
        approvalStatus: awaitingApproval ? 'Admin Approval' : (accountRow.validity_approval_status || 'NONE'),
        awaitingApproval,
        openExtendValidityModal: Boolean(isExpired && !awaitingApproval),
        openValidityModal: Boolean(isExpired),
        modalType: isExpired ? (awaitingApproval ? 'approval_wait' : 'extend_validity') : 'none',
        modalAction: isExpired ? 'OPEN_EXTEND_VALIDITY_MODAL' : 'NONE'
    };
}

async function getAuthorizedAccount(req, allowExpired = false) {
    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearerToken) return { error: 'Unauthorized: Bearer token required.' };
    const session = verifySessionToken(bearerToken);
    if (!session) return { error: 'Unauthorized: Invalid or expired session.' };

    if (session.role === 'SuperAdmin') {
        return {
            account: {
                composite_user_id: session.composite_user_id || 'super_admin',
                user_id: session.user_id || 'super_admin',
                company_id: session.company_id || '101',
                role: 'SuperAdmin',
                status: 'Active'
            },
            isExpired: false,
            awaitingApproval: false
        };
    }

    const { data: account, error } = await supabaseServer
        .from('accounts_master')
        .select('*')
        .eq('composite_user_id', session.composite_user_id)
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
            error: meta.awaitingApproval ? 'Wait for Admin Approval.' : 'Validity expired.',
            expired: true,
            ...meta,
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
        const action = String(body.action || '').trim();
        const companyId = sanitizeCompanyId(body.company_id || body.payload?.company_id || '101');
        const srcPayload = (body.payload && Object.keys(body.payload).length > 0) ? body.payload : body;
        const idempotencyKey = String(req.headers?.['x-idempotency-key'] || body.idempotency_key || '').trim();

        const publicActions = new Set([
            'auth_login',
            'authenticate_user',
            'register_new_license',
            'preview_single_license',
            'recover_password',
            'get_payment_accounts',
            'submit_payment_sms'
        ]);
        const validityAllowedActions = new Set([
            'open_extend_validity_modal',
            'get_extend_validity_cart',
            'preview_validity_cart',
            'buy_validity'
        ]);

        if (publicActions.has(action)) {
            const rl = await checkRateLimit(`${action}:${getClientIp(req)}`, 20, 60_000);
            if (!rl.allowed) {
                return res.status(429).json({ success: false, message: `Rate limit exceeded. Retry in ${rl.retryAfterSec}s.` });
            }
        }

        let authCtx = null;
        if (!publicActions.has(action)) {
            authCtx = await getAuthorizedAccount(req, validityAllowedActions.has(action));
            if (authCtx.error) {
                return res.status(401).json({ success: false, message: authCtx.error, expired: Boolean(authCtx.expired) });
            }
        }

        const actor = authCtx?.account;
        const compUserId = actor?.composite_user_id;

        switch (action) {
            case 'get_payment_accounts': {
                const ch = String(srcPayload.channel || '').trim().toLowerCase();
                let q = supabaseServer.from('payment_accounts').select('*').eq('is_active', true).order('priority', { ascending: true });
                if (ch) q = q.eq('channel_type', ch);
                const { data, error } = await q;
                if (error) throw error;
                return res.status(200).json({ success: true, accounts: data || [] });
            }

            case 'submit_payment_sms': {
                const idem = await checkAndStoreIdempotency(idempotencyKey, action, companyId);
                if (idem.duplicate) {
                    return res.status(200).json({ success: true, duplicate: true, status: 'DUPLICATE_IGNORED' });
                }

                const txnId = normalizeTxnId(srcPayload.txn_id || srcPayload.trx_id);
                const amount = roundMoney(srcPayload.amount || 0);
                if (!txnId || !(amount > 0)) {
                    return res.status(400).json({ success: false, message: 'Valid txn_id and positive amount are required.' });
                }

                const direction = String(srcPayload.direction || 'outgoing').toLowerCase();
                const channel = String(srcPayload.mfs_channel || 'nagad').toLowerCase();
                const targetCompId = sanitizeCompositeUserId(srcPayload.composite_user_id || compUserId || '');

                const { data: existingInbox } = await supabaseServer
                    .from('mobile_banking_sms_inbox')
                    .select('*')
                    .eq('company_id', companyId)
                    .eq('txn_id', txnId)
                    .maybeSingle();

                const matched = Boolean(existingInbox && Math.abs(Number(existingInbox.amount || 0) - amount) < 0.01);

                if (direction === 'incoming') {
                    const crossStatus = matched ? 'CROSS_MATCHED' : 'INCOMING_ONLY';
                    const status = matched ? 'matched_pending_approval' : 'wait_for_admin_approval';
                    const rowBody = {
                        company_id: companyId,
                        composite_user_id: targetCompId || existingInbox?.composite_user_id || null,
                        mfs_channel: channel,
                        sender_account: String(srcPayload.sender_account || '').slice(0, 32),
                        receiver_account: String(srcPayload.receiver_account || '').slice(0, 32),
                        txn_id: txnId,
                        amount,
                        incoming_sms: String(srcPayload.incoming_sms || '').slice(0, 600),
                        payment_datetime: String(srcPayload.payment_datetime || new Date().toISOString()).slice(0, 60),
                        cross_check_status: crossStatus,
                        status,
                        updated_at: new Date().toISOString()
                    };
                    if (existingInbox) {
                        await supabaseServer.from('mobile_banking_sms_inbox').update(rowBody).eq('id', existingInbox.id);
                    } else {
                        await supabaseServer.from('mobile_banking_sms_inbox').insert([rowBody]);
                    }
                    return res.status(200).json({ success: true, status, cross_check: { status: crossStatus } });
                }

                const crossStatus = matched ? 'CROSS_MATCHED' : 'PENDING_RECEIVER_SMS';
                const status = matched ? 'matched_pending_approval' : 'wait_for_admin_approval';

                const { data: subRow, error: subErr } = await supabaseServer
                    .from('payment_submissions')
                    .insert([{
                        company_id: Number(companyId) || 101,
                        composite_user_id: targetCompId || null,
                        buyer_name: String(srcPayload.buyer_name || '').slice(0, 120),
                        buyer_email: String(srcPayload.buyer_email || '').slice(0, 120),
                        buyer_mobile: String(srcPayload.buyer_mobile || '').slice(0, 30),
                        mfs_channel: channel,
                        amount,
                        txn_id: txnId,
                        status
                    }])
                    .select('id')
                    .single();
                if (subErr) throw subErr;

                const inboxPatch = {
                    composite_user_id: targetCompId || existingInbox?.composite_user_id || null,
                    outgoing_sms: String(srcPayload.outgoing_sms || '').slice(0, 600),
                    matched_outgoing_id: subRow?.id || null,
                    cross_check_status: crossStatus,
                    status,
                    updated_at: new Date().toISOString()
                };

                if (existingInbox) {
                    await supabaseServer.from('mobile_banking_sms_inbox').update(inboxPatch).eq('id', existingInbox.id);
                } else {
                    await supabaseServer.from('mobile_banking_sms_inbox').insert([{
                        company_id: companyId,
                        mfs_channel: channel,
                        sender_account: String(srcPayload.sender_account || '').slice(0, 32),
                        receiver_account: String(srcPayload.receiver_account || '').slice(0, 32),
                        txn_id: txnId,
                        amount,
                        payment_datetime: String(srcPayload.payment_datetime || new Date().toISOString()).slice(0, 60),
                        ...inboxPatch
                    }]);
                }

                return res.status(200).json({
                    success: true,
                    status,
                    cross_check: { status: crossStatus, matched_outgoing_id: subRow?.id || null }
                });
            }

            case 'auth_login': {
                const username = String(srcPayload.username || srcPayload.user_name || '').trim();
                const password = String(srcPayload.password || '').trim();
                const { data: vaultRow } = await supabaseServer
                    .from('super_admin_vault')
                    .select('*')
                    .eq('admin_id', username)
                    .maybeSingle();
                if (!vaultRow || !verifyPassword(password, String(vaultRow.password).trim())) {
                    return res.status(401).json({ success: false, message: 'ভুল এডমিন আইডি বা পাসওয়ার্ড!' });
                }
                const sessionToken = signSessionToken({
                    composite_user_id: username,
                    user_id: username,
                    company_id: companyId,
                    role: 'SuperAdmin',
                    iat: Date.now(),
                    exp: Date.now() + 86400000
                });
                return res.status(200).json({ success: true, session_token: sessionToken, role: 'SuperAdmin' });
            }

            case 'authenticate_user': {
                const userName = String(srcPayload.user_name || srcPayload.username || '').trim();
                const password = String(srcPayload.password || '').trim();
                const { data, error } = await supabaseServer
                    .from('accounts_master')
                    .select('*')
                    .eq('company_id', companyId)
                    .eq('user_name', userName)
                    .maybeSingle();
                if (error || !data || !verifyPassword(password, data.password)) {
                    return res.status(401).json({ success: false, message: 'ভুল ইউজারনেম অথবা পাসওয়ার্ড!' });
                }
                if (data.status === 'Pending') {
                    return res.status(403).json({ success: false, message: 'আপনার অ্যাকাউন্টটি এখনো পেন্ডিং রয়েছে।' });
                }
                const meta = getValidityStateMeta(data);
                const sessionToken = signSessionToken({
                    composite_user_id: data.composite_user_id,
                    company_id: data.company_id,
                    role: data.role || 'User',
                    token_version: Number(data.token_version || 1),
                    iat: Date.now(),
                    exp: Date.now() + 86400000
                });
                const { password: _omit, ...safeUser } = data;
                return res.status(200).json({
                    success: true,
                    session_token: sessionToken,
                    user: { ...safeUser, coupon_code: data.coupon_code || computeFixedCouponCode(data.user_id, data.buyer_mobile) },
                    ...meta
                });
            }

            case 'register_new_license': {
                const name = String(srcPayload.name || '').trim();
                const mobile = String(srcPayload.mobile || '').trim();
                const email = String(srcPayload.email || '').trim();
                if (!name || !isValidPhoneFormat(mobile) || (email && !isValidEmailFormat(email))) {
                    return res.status(400).json({ success: false, message: 'নাম, মোবাইল এবং ইমেইল সঠিকভাবে দিন।' });
                }
                const gatewayInfo = await verifyAndConsumeGatewayPayment({
                    supabaseServer,
                    gatewayRef: srcPayload.gateway_ref,
                    expectedAmount: DEFAULT_SINGLE_ID_PRICE,
                    companyId,
                    compositeUserId: null,
                    contextType: 'NEW_LICENSE'
                });
                if (!gatewayInfo.verified) {
                    return res.status(400).json({ success: false, message: gatewayInfo.message || 'পেমেন্ট ভেরিফিকেশন ব্যর্থ হয়েছে।' });
                }
                const generatedUserId = `user_${Date.now().toString().slice(-4)}_${crypto.randomInt(100, 999)}`;
                const generatedUserName = `user_${crypto.randomInt(100000, 999999)}`;
                const plainPassword = generateStrongPassword8(8);
                const couponCode = computeFixedCouponCode(generatedUserId, mobile);
                const { data: created, error } = await supabaseServer
                    .from('accounts_master')
                    .insert([{
                        company_id: companyId,
                        user_id: generatedUserId,
                        user_name: generatedUserName,
                        password: hashPassword(plainPassword),
                        coupon_code: couponCode,
                        role: 'User',
                        status: 'Pending',
                        request_type: 'Single',
                        buyer_name: name,
                        buyer_mobile: mobile,
                        buyer_email: email,
                        wallet_balance: 0,
                        validity_days: 30,
                        token_version: 1
                    }])
                    .select('id, user_id, user_name, buyer_email, coupon_code, status')
                    .single();
                if (error) throw error;

                await safeSendEmail(sendNewLicenseEmail, {
                    toEmail: email,
                    buyerName: name,
                    userName: generatedUserName,
                    password: plainPassword
                }, 'register_new_license');

                return res.status(200).json({ success: true, data: created, gateway: gatewayInfo });
            }

            case 'user_password_change': {
                const oldPass = String(srcPayload.old_password || '');
                const newPass = String(srcPayload.new_password || '');
                const newUserName = String(srcPayload.new_username || actor.user_name).trim();
                if (!oldPass || !newPass || newPass.length < 6) {
                    return res.status(400).json({ success: false, message: 'সঠিক পুরাতন ও কমপক্ষে ৬ অক্ষরের নতুন পাসওয়ার্ড দিন।' });
                }
                if (!verifyPassword(oldPass, actor.password)) {
                    return res.status(401).json({ success: false, message: 'পুরাতন পাসওয়ার্ডটি ভুল দিয়েছেন!' });
                }
                const nextVersion = Number(actor.token_version || 1) + 1;
                const { error } = await supabaseServer
                    .from('accounts_master')
                    .update({ user_name: newUserName, password: hashPassword(newPass), token_version: nextVersion })
                    .eq('composite_user_id', compUserId);
                if (error) throw error;

                await safeSendEmail(sendPasswordChangedEmail, {
                    toEmail: actor.buyer_email,
                    newUserName,
                    newPassword: newPass
                }, 'user_password_change');

                return res.status(200).json({ success: true, message: 'ইউজারনেম ও পাসওয়ার্ড আপডেট হয়েছে!' });
            }

            case 'fetch_chats': {
                const channel = ALLOWED_CHAT_CHANNELS.has(srcPayload.channel) ? srcPayload.channel : 'Public_Forum';
                const { data, error } = await supabaseServer
                    .from('forum_chat')
                    .select('*')
                    .eq('company_id', actor.company_id || companyId)
                    .eq('chat_channel', channel)
                    .order('created_at', { ascending: true });
                if (error) throw error;
                return res.status(200).json({ success: true, messages: data || [] });
            }

            case 'send_chat': {
                const channel = ALLOWED_CHAT_CHANNELS.has(srcPayload.channel) ? srcPayload.channel : 'Public_Forum';
                const message = String(srcPayload.message || '').replace(/[<>]/g, '').trim();
                if (!message || message.length > MAX_CHAT_LENGTH) {
                    return res.status(400).json({ success: false, message: 'Invalid chat message.' });
                }
                const { error } = await supabaseServer.from('forum_chat').insert([{
                    company_id: actor.company_id || companyId,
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
                return res.status(400).json({ success: false, message: `Unsupported action: ${action}` });
        }
    } catch (error) {
        console.error('[PROXY ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Internal server error.' });
    }
}
