import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.SIGMAPHD_URL || process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SIGMAPHD_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();

const SUPER_ADMIN_USER = String(process.env.SUPER_ADMIN_USERNAME || 'sigmaphd').trim();
const SUPER_ADMIN_PASS = String(process.env.SUPER_ADMIN_PASSWORD || '123456').trim();

const ALL_ADMIN_PERMISSIONS = {
    all_permissions: true,
    sms_ingest: true,
    sms_inbox: true,
    sms_decide: true,
    approval_fetch: true,
    approval_decide: true,
    accounts_view: true,
    admin_sync_bypass: true,
    rate_limit_bypass: true
};

const supabaseServer = createClient(supabaseUrl || '', supabaseServiceKey || '', {
    auth: { persistSession: false, autoRefreshToken: false }
});

function toPositiveInt(val) {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function toBigIntOrNull(val) {
    const digits = String(val ?? '').trim();
    if (!/^\d+$/.test(digits)) return null;
    const n = Number(digits);
    return Number.isSafeInteger(n) ? n : digits;
}

function sanitizeFilterValue(val) {
    return String(val || '').replace(/[^a-zA-Z0-9_@.-]/g, '').slice(0, 64);
}

function normalizeTxnId(raw) {
    return String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/(BALANCE|TK|BDT)$/i, '')
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 40);
}

function normalizeOrderType(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'buy lot' || v === 'lot' || v === 'buy_lot') return 'Buy Lot';
    if (v === 'buy validity' || v === 'validity' || v === 'buy_validity') return 'Buy Validity';
    return 'New License';
}

function normalizeDecision(raw) {
    const v = String(raw || '').trim().toUpperCase();
    return v === 'REJECTED' || v === 'REJECT' ? 'Rejected' : 'Approved';
}

function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length === 13) return digits.slice(2);
    return digits.slice(-11);
}

function detectMfsChannel(text, fallback = 'nagad') {
    const t = String(text || '');
    if (/\bbkash\b/i.test(t)) return 'bkash';
    if (/\bnagad\b/i.test(t)) return 'nagad';
    if (/\brocket\b|\bnexuspay\b|\b16216\b/i.test(t)) return 'rocket';
    const fb = String(fallback || '').toLowerCase();
    return ['bkash', 'nagad', 'rocket'].includes(fb) ? fb : 'nagad';
}

function normalizeRole(role) {
    const r = String(role || '').trim().toLowerCase();
    if (['superadmin', 'super_admin', 'super-admin', 'root', 'owner'].includes(r)) return 'SuperAdmin';
    if (['admin', 'company_admin', 'company-admin', 'administrator'].includes(r)) return 'Admin';
    return String(role || '').trim();
}

function signSessionToken(payloadObj) {
    const exp = Date.now() + 24 * 60 * 60 * 1000;
    const data = Buffer.from(JSON.stringify({ ...payloadObj, iat: Date.now(), exp })).toString('base64url');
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

function safeEqual(a, b) {
    const ba = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    if (ba.length !== bb.length || ba.length === 0) return false;
    return crypto.timingSafeEqual(ba, bb);
}

async function handleAdminLogin(body, srcPayload, requestedCompanyId) {
    const username = String(srcPayload.username ?? body.username ?? '').trim();
    const password = String(srcPayload.password ?? body.password ?? '');
    const companyId = String(srcPayload.company_id ?? requestedCompanyId ?? '101').trim() || '101';

    if (!username || !password) {
        return { status: 400, json: { success: false, message: 'Username এবং password আবশ্যক।' } };
    }

    if (safeEqual(username, SUPER_ADMIN_USER) && safeEqual(password, SUPER_ADMIN_PASS)) {
        const token = signSessionToken({
            composite_user_id: 'super_admin',
            user_id: username,
            company_id: companyId,
            role: 'SuperAdmin',
            permissions: ALL_ADMIN_PERMISSIONS
        });
        return {
            status: 200,
            json: {
                success: true,
                role: 'SuperAdmin',
                company_id: companyId,
                permissions: ALL_ADMIN_PERMISSIONS,
                session_token: token
            }
        };
    }

    const safeUser = sanitizeFilterValue(username);
    const { data: acc } = await supabaseServer
        .from('accounts_master')
        .select('id, company_id, user_id, composite_user_id, role, status, password, token_version')
        .or(`composite_user_id.eq.${safeUser},user_id.eq.${safeUser}`)
        .limit(1)
        .maybeSingle();

    const role = normalizeRole(acc?.role);
    if (acc && ['Admin', 'SuperAdmin'].includes(role) && acc.password && safeEqual(password, acc.password)) {
        const cid = String(acc.company_id || companyId);
        const token = signSessionToken({
            composite_user_id: acc.composite_user_id || username,
            user_id: acc.user_id || username,
            company_id: cid,
            role,
            token_version: Number(acc.token_version || 1),
            permissions: ALL_ADMIN_PERMISSIONS
        });
        return {
            status: 200,
            json: {
                success: true,
                role,
                company_id: cid,
                permissions: ALL_ADMIN_PERMISSIONS,
                session_token: token
            }
        };
    }

    return { status: 401, json: { success: false, message: 'ভুল Admin/SuperAdmin আইডি বা পাসওয়ার্ড।' } };
}

function assertAdminScope(actor) {
    const role = normalizeRole(actor?.role);
    if (!['Admin', 'SuperAdmin'].includes(role)) {
        return { ok: false, status: 403, message: 'Forbidden: Admin access required.', actor_role: role || null };
    }
    return { ok: true };
}

function resolveCompanyScope(actor, requestedCompanyId, fallbackCompanyId = '101') {
    const reqCid = String(requestedCompanyId || '').trim();
    const actorCid = String(actor?.company_id || '').trim();
    const fbCid = String(fallbackCompanyId || '101').trim() || '101';
    return reqCid || actorCid || fbCid;
}

async function getAuthorizedAdmin(req, body, payload) {
    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerSession = String(req.headers?.['x-sigma-session'] || '').trim();
    const token = bearerToken || headerSession || String(body?.session_token || '').trim();
    if (!token) return { error: 'Unauthorized: Bearer authorization header required.' };

    const session = verifySessionToken(token);
    if (!session) return { error: 'Unauthorized: Invalid or expired session token.' };

    const role = normalizeRole(session.role);
    if (role === 'SuperAdmin' || role === 'Admin') {
        return {
            account: {
                composite_user_id: session.composite_user_id || role.toLowerCase(),
                user_id: session.user_id || role.toLowerCase(),
                company_id: session.company_id || body?.company_id || payload?.company_id || '101',
                role,
                status: 'Active',
                permissions: ALL_ADMIN_PERMISSIONS
            }
        };
    }

    return { error: 'Forbidden: Admin access required.' };
}

function parseIncomingSms(rawText, fallbackChannel = 'nagad') {
    const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
    const channel = detectMfsChannel(clean, fallbackChannel);
    const fromMatch = clean.match(/\b(?:from|sender|a\/c)\s*[:\-]?\s*['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i);
    const amtMatch = clean.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const trxMatch = clean.match(/\b(?:TxnID|TxnId|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,20})(?=$|\s|BALANCE|TK|BDT)/i);
    const dtMatch = clean.match(/(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}(?:\s+[01]?\d:[0-5]\d(?::[0-5]\d)?(?:\s*(?:AM|PM))?)?)/i);

    return {
        channel,
        sender_account: fromMatch ? normalizePhone(fromMatch[1]) : '',
        amount: amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null,
        txn_id: trxMatch ? normalizeTxnId(trxMatch[1]) : '',
        payment_datetime: dtMatch ? dtMatch[1].trim() : null
    };
}

async function crossCheckIncomingAgainstInbox(targetCid, incoming) {
    const incomingAmount = Number(incoming?.amount);
    const fallback = {
        status: 'PENDING_OUTGOING',
        score: 0,
        matched_outgoing_id: null,
        expected_amount: Number.isFinite(incomingAmount) ? incomingAmount : null,
        amount_match: false,
        channel_match: false,
        sender_match: false,
        stale_timestamp: false
    };
    if (!incoming?.txn_id) return fallback;

    const { data: existingRows } = await supabaseServer
        .from('mobile_banking_sms_inbox')
        .select('id, company_id, mfs_channel, sender_account, amount, txn_id, created_at')
        .eq('company_id', String(targetCid))
        .eq('txn_id', incoming.txn_id)
        .order('created_at', { ascending: false })
        .limit(1);

    if (!Array.isArray(existingRows) || existingRows.length === 0) {
        return { ...fallback, score: 25 };
    }

    const prev = existingRows[0];
    const prevAmt = Number(prev.amount);
    const amountMatch = Number.isFinite(prevAmt) && Number.isFinite(incomingAmount) && Math.abs(prevAmt - incomingAmount) < 0.01;
    const channelMatch = String(prev.mfs_channel || '').toLowerCase() === String(incoming.channel || '').toLowerCase();
    const senderMatch = !incoming.sender_account || !prev.sender_account || normalizePhone(incoming.sender_account) === normalizePhone(prev.sender_account);

    return {
        status: amountMatch && channelMatch ? 'CROSS_MATCHED' : 'AMOUNT_MISMATCH',
        score: 50 + (amountMatch ? 25 : 0) + (channelMatch ? 15 : 0) + (senderMatch ? 10 : 0),
        matched_outgoing_id: prev.id,
        expected_amount: Number.isFinite(prevAmt) ? prevAmt : incomingAmount,
        amount_match: amountMatch,
        channel_match: channelMatch,
        sender_match: senderMatch,
        stale_timestamp: false
    };
}

async function activateLinkedPendingLicense(targetCid, row) {
    const senderDigits = normalizePhone(row.sender_account);
    if (!senderDigits || senderDigits.length < 7) return null;

    const { data: candidates } = await supabaseServer
        .from('accounts_master')
        .select('id, company_id, user_id, composite_user_id, buyer_mobile, status, request_type, activated_at, validity_days, validity_expires_at')
        .eq('company_id', String(targetCid))
        .eq('status', 'Pending')
        .eq('request_type', 'Single')
        .order('id', { ascending: false })
        .limit(20);

    const matched = (candidates || []).find((acc) => {
        const accDigits = normalizePhone(acc.buyer_mobile);
        return accDigits && (accDigits === senderDigits || accDigits.endsWith(senderDigits.slice(-10)));
    });

    if (!matched) return null;

    const now = new Date();
    const days = Number(matched.validity_days) > 0 ? Number(matched.validity_days) : 30;
    const expiresAtIso = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

    const { data: activated, error } = await supabaseServer
        .from('accounts_master')
        .update({
            status: 'Active',
            activated_at: matched.activated_at || now.toISOString(),
            validity_days: days,
            validity_expires_at: expiresAtIso,
            validity_approval_status: 'Approved'
        })
        .eq('id', matched.id)
        .select('id, company_id, user_id, composite_user_id, status, activated_at, validity_expires_at')
        .maybeSingle();

    if (error) {
        console.warn('[AUTO LICENSE ACTIVATE WARNING]:', error.message || error);
        return null;
    }
    return activated;
}

async function ingestIncomingPaymentSms(targetCid, payload = {}, actor = null) {
    const rawText = payload.incoming_sms || payload.raw_message || '';
    const parsed = parseIncomingSms(rawText, payload.mfs_channel);
    const channel = detectMfsChannel(rawText, payload.mfs_channel || parsed.channel);
    const txnId = normalizeTxnId(payload.txn_id || payload.trx_id || parsed.txn_id);
    const senderAccount = normalizePhone(payload.sender_account || parsed.sender_account);
    const amount = Number(payload.amount ?? parsed.amount);
    const orderType = normalizeOrderType(payload.order_type || payload.request_type || 'New License');

    if (!txnId || !Number.isFinite(amount) || amount <= 0) {
        throw new Error('Valid txn_id এবং positive amount প্রয়োজন।');
    }

    const incoming = {
        company_id: String(targetCid),
        order_type: orderType,
        mfs_channel: channel,
        sender_account: senderAccount,
        amount,
        txn_id: txnId,
        payment_datetime: String(payload.payment_datetime || parsed.payment_datetime || new Date().toISOString()).slice(0, 64),
        incoming_sms: String(rawText || `Received Tk ${amount} from ${senderAccount} TxnID ${txnId}`).slice(0, 1000),
        notes: String(payload.notes || '').slice(0, 300)
    };

    const crossCheck = await crossCheckIncomingAgainstInbox(targetCid, incoming);
    const actorTag = actor?.composite_user_id || actor?.user_id || 'admin_auto_sms';

    const record = {
        ...incoming,
        expected_amount: crossCheck.expected_amount,
        cross_check_status: crossCheck.status,
        cross_check_score: crossCheck.score,
        matched_outgoing_id: crossCheck.matched_outgoing_id,
        stale_timestamp: crossCheck.stale_timestamp,
        status: 'wait_for_admin_approval',
        ingested_by: actorTag,
        updated_at: new Date().toISOString()
    };

    const { data, error } = await supabaseServer
        .from('mobile_banking_sms_inbox')
        .upsert(record, { onConflict: 'company_id,txn_id' })
        .select('*')
        .single();

    if (error) throw error;

    return { row: data, cross_check: crossCheck, auto_approved: false, activated_account: null };
}

async function decideIncomingPaymentSms(targetCid, payload = {}, actor = null) {
    const decision = normalizeDecision(payload.decision);
    const requestId = toPositiveInt(payload.id || payload.request_id);
    const txnId = normalizeTxnId(payload.txn_id || payload.trx_id);

    let query = supabaseServer.from('mobile_banking_sms_inbox').select('*').eq('company_id', String(targetCid));
    if (requestId) query = query.eq('id', requestId);
    else if (txnId) query = query.eq('txn_id', txnId);
    else throw new Error('id অথবা txn_id প্রয়োজন।');

    const { data: row, error: fetchErr } = await query.single();
    if (fetchErr || !row) throw new Error('Incoming SMS রেকর্ড পাওয়া যায়নি।');

    const currentStatus = String(row.status || '').toUpperCase();
    const alreadyConsumed = decision === 'Approved' && currentStatus === 'APPROVED';

    const actorTag = actor?.composite_user_id || actor?.user_id || 'admin';
    const orderType = normalizeOrderType(payload.order_type || row.order_type || 'New License');

    let activatedAccount = null;
    if (decision === 'Approved' && orderType === 'New License') {
        activatedAccount = await activateLinkedPendingLicense(targetCid, row);
    }

    const { data: updated, error: updErr } = await supabaseServer
        .from('mobile_banking_sms_inbox')
        .update({
            order_type: orderType,
            status: decision === 'Approved' ? 'APPROVED' : 'REJECTED',
            decided_by: actorTag,
            decided_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        })
        .eq('id', row.id)
        .select('*')
        .single();

    if (updErr) throw updErr;
    return { updated, alreadyConsumed, activatedAccount };
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-sigma-session, x-sigma-admin-sync');

    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') {
        res.setHeader('Allow', ['POST', 'OPTIONS']);
        return res.status(405).json({ success: false, message: `Method ${req.method} Not Allowed` });
    }

    if (!supabaseUrl || !supabaseServiceKey || !SESSION_SECRET || SESSION_SECRET.length < 32) {
        return res.status(500).json({ success: false, message: 'Server security configuration error.' });
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { action, company_id = '101', payload = {} } = body;
        const srcPayload = (payload && Object.keys(payload).length > 0) ? payload : body;

        if (action === 'auth_login' || action === 'admin_login') {
            const loginRes = await handleAdminLogin(body, srcPayload, company_id);
            return res.status(loginRes.status).json(loginRes.json);
        }

        const authCtx = await getAuthorizedAdmin(req, body, srcPayload);
        if (authCtx.error) {
            return res.status(401).json({ success: false, message: authCtx.error });
        }

        const actor = authCtx.account;
        const scopeCheck = assertAdminScope(actor);
        if (!scopeCheck.ok) {
            return res.status(scopeCheck.status).json({
                success: false,
                message: scopeCheck.message,
                actor_role: scopeCheck.actor_role
            });
        }

        const targetCid = resolveCompanyScope(actor, srcPayload.company_id, company_id);
        const valCompanyFilter = toBigIntOrNull(targetCid) ?? targetCid;

        switch (action) {
            case 'fetch_pending_approvals': {
                const [licRes, valRes, lotRes] = await Promise.all([
                    supabaseServer.from('accounts_master').select('*').eq('company_id', String(targetCid)).eq('status', 'Pending').neq('request_type', 'Lot').order('id', { ascending: true }),
                    supabaseServer.from('validity_extension_requests').select('*').eq('company_id', valCompanyFilter).eq('status', 'Admin Approval').order('id', { ascending: true }),
                    supabaseServer.from('accounts_master').select('*').eq('company_id', String(targetCid)).eq('request_type', 'Lot').in('status', ['Lot_Pending', 'Pending_Approval', 'Pending']).order('id', { ascending: true })
                ]);
                if (licRes.error) throw licRes.error;
                if (valRes.error) throw valRes.error;
                if (lotRes.error) throw lotRes.error;
                return res.status(200).json({
                    success: true,
                    company_id: String(targetCid),
                    pending_licenses: licRes.data || [],
                    pending_validity: valRes.data || [],
                    pending_lots: lotRes.data || []
                });
            }

            case 'fetch_supervisors_and_accounts': {
                const { data, error } = await supabaseServer.from('accounts_master').select('*').eq('company_id', String(targetCid)).order('id', { ascending: true });
                if (error) throw error;
                return res.status(200).json({ success: true, company_id: String(targetCid), accounts: data || [] });
            }

            case 'ingest_incoming_payment_sms': {
                const result = await ingestIncomingPaymentSms(targetCid, srcPayload, actor);
                return res.status(200).json({
                    success: true,
                    company_id: String(targetCid),
                    auto_approved: result.auto_approved,
                    activated_account: result.activated_account,
                    message: result.row,
                    cross_check: result.cross_check
                });
            }

            case 'fetch_incoming_sms_inbox': {
                let query = supabaseServer.from('mobile_banking_sms_inbox').select('*').eq('company_id', String(targetCid)).order('created_at', { ascending: false }).limit(200);
                if (srcPayload.status && String(srcPayload.status).toUpperCase() !== 'ALL') {
                    query = query.eq('status', String(srcPayload.status).toUpperCase());
                }
                const { data, error } = await query;
                if (error) throw error;
                return res.status(200).json({ success: true, company_id: String(targetCid), messages: data || [], inbox: data || [] });
            }

            case 'decide_incoming_sms': {
                const decision = normalizeDecision(srcPayload.decision);
                const resDec = await decideIncomingPaymentSms(targetCid, srcPayload, actor);
                return res.status(200).json({
                    success: true,
                    decision,
                    already_consumed: resDec.alreadyConsumed,
                    activated_account: resDec.activatedAccount,
                    message: resDec.updated
                });
            }

            default:
                return res.status(400).json({ success: false, message: 'Invalid approval proxy action.' });
        }
    } catch (error) {
        console.error('[APPROVAL PROXY ERROR]:', error);
        const msg = error?.message || 'Internal server error.';
        const status = /ইতিমধ্যে ব্যবহৃত|already been consumed|23505/i.test(msg) ? 409 : 500;
        return res.status(status).json({ success: false, message: msg });
    }
}
