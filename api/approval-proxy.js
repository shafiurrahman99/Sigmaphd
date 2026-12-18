import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.SIGMAPHD_URL || process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SIGMAPHD_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();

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

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [data, sig] = token.split('.');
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

function assertAdminScope(actor, requestedCompanyId) {
    const role = String(actor?.role || '');
    if (!['Admin', 'SuperAdmin'].includes(role)) {
        return { ok: false, status: 403, message: 'Forbidden: Admin access required.' };
    }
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

async function getAuthorizedAdmin(req, body, payload) {
    const authHeader = req.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = bearerToken || String(body?.session_token || '').trim();
    if (!token) return { error: 'Unauthorized: Session token required.' };

    const session = verifySessionToken(token);
    if (!session) return { error: 'Unauthorized: Invalid or expired session token.' };

    if (session.role === 'SuperAdmin') {
        return {
            account: {
                composite_user_id: session.composite_user_id || 'super_admin',
                user_id: session.user_id || 'super_admin',
                company_id: session.company_id || body?.company_id || payload?.company_id || '101',
                role: 'SuperAdmin',
                status: 'Active'
            }
        };
    }

    const { data: account, error } = await supabaseServer
        .from('accounts_master')
        .select('id, company_id, user_id, composite_user_id, role, status, token_version, session_revoked_at')
        .eq('composite_user_id', session.composite_user_id)
        .single();

    if (error || !account) return { error: 'Account not found.' };
    if (account.status === 'Pending') return { error: 'Account is pending approval.' };

    if (account.session_revoked_at) {
        const revokedMs = new Date(account.session_revoked_at).getTime();
        const issuedMs = Number(session.iat || 0);
        if (!Number.isNaN(revokedMs) && (!issuedMs || issuedMs < revokedMs)) {
            return { error: 'Session revoked. Please sign in again.' };
        }
    }

    if (session.token_version && Number(account.token_version || 1) !== Number(session.token_version)) {
        return { error: 'Session expired. Please sign in again.' };
    }

    return { account };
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
    if (!validRequestId) throw new Error('Invalid validity extension request ID.');

    const { data: reqItem, error: rErr } = await supabaseServer
        .from('validity_extension_requests')
        .select('*')
        .eq('id', validRequestId)
        .single();
    if (rErr || !reqItem) throw new Error('Validity extension request খুঁজে পাওয়া যায়নি।');

    if (!isSuperAdmin && scopedCompanyId && String(reqItem.company_id || '').trim() !== String(scopedCompanyId).trim()) {
        throw new Error('Forbidden: Validity request belongs to another company.');
    }

    let accQuery = supabaseServer.from('accounts_master').select('*');
    accQuery = reqItem.account_id
        ? accQuery.eq('id', reqItem.account_id)
        : accQuery.eq('composite_user_id', reqItem.composite_user_id);

    const { data: accItem, error: aErr } = await accQuery.single();
    if (aErr || !accItem) throw new Error('Target account খুঁজে পাওয়া যায়নি।');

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
        .update({ status: 'Approved', approved_at: new Date().toISOString() })
        .eq('id', validRequestId)
        .select()
        .single();
    if (uErr) throw uErr;

    return updatedReq;
}

async function decideLotApproval(payload = {}, targetCid, isSuperAdmin = false) {
    const lotId = String(payload.lot_id || '').trim();
    const requestId = toPositiveInt(payload.request_id);
    const decision = String(payload.decision || 'Approved').trim() === 'Rejected' ? 'Rejected' : 'Approved';
    const nextStatus = decision === 'Approved' ? 'In_Stock' : 'Rejected';

    let query = supabaseServer
        .from('accounts_master')
        .update({ status: nextStatus })
        .eq('company_id', String(targetCid))
        .eq('request_type', 'Lot')
        .in('status', ['Lot_Pending', 'Pending_Approval', 'Pending']);

    if (lotId) {
        query = query.eq('lot_id', lotId);
    } else if (requestId) {
        query = query.eq('id', requestId);
    } else {
        throw new Error('lot_id অথবা request_id প্রয়োজন।');
    }

    const { data: updatedRows, error } = await query
        .select('id, company_id, lot_id, owner_id, status, request_type');
    if (error) throw error;
    if (!updatedRows || updatedRows.length === 0) {
        throw new Error('পেন্ডিং লট খুঁজে পাওয়া যায়নি বা ইতিমধ্যে প্রসেস হয়েছে।');
    }

    return {
        lot_id: lotId || updatedRows[0].lot_id,
        updated_count: updatedRows.length,
        status: nextStatus
    };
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

        const authCtx = await getAuthorizedAdmin(req, body, srcPayload);
        if (authCtx.error) {
            return res.status(401).json({ success: false, message: authCtx.error });
        }

        const actor = authCtx.account;
        const targetCid = resolveCompanyScope(actor, srcPayload.company_id, company_id);
        const scopeCheck = assertAdminScope(actor, targetCid);
        if (!scopeCheck.ok) {
            return res.status(scopeCheck.status).json({ success: false, message: scopeCheck.message });
        }

        const isSuper = actor.role === 'SuperAdmin';
        const valCompanyFilter = toBigIntOrNull(targetCid) ?? targetCid;

        switch (action) {
            case 'fetch_pending_approvals': {
                const [licRes, valRes, lotRes] = await Promise.all([
                    supabaseServer
                        .from('accounts_master')
                        .select('id, company_id, user_id, composite_user_id, role, status, request_type, lot_id, owner_id, buyer_name, buyer_mobile, buyer_email, coupon_code, wallet_balance, validity_days, upline_id, created_at, user_name, activated_at, validity_expires_at, pending_validity_days, validity_approval_status')
                        .eq('company_id', String(targetCid))
                        .eq('status', 'Pending')
                        .neq('request_type', 'Lot')
                        .order('id', { ascending: true }),
                    supabaseServer
                        .from('validity_extension_requests')
                        .select('*')
                        .eq('company_id', valCompanyFilter)
                        .eq('status', 'Admin Approval')
                        .order('id', { ascending: true }),
                    supabaseServer
                        .from('accounts_master')
                        .select('id, company_id, lot_id, owner_id, user_id, user_name, status, request_type, created_at')
                        .eq('company_id', String(targetCid))
                        .eq('request_type', 'Lot')
                        .in('status', ['Lot_Pending', 'Pending_Approval', 'Pending'])
                        .order('id', { ascending: true })
                ]);

                if (licRes.error) throw licRes.error;
                if (valRes.error) throw valRes.error;
                if (lotRes.error) throw lotRes.error;

                const lotGrouped = new Map();
                for (const row of (lotRes.data || [])) {
                    const key = String(row.lot_id || `row_${row.id}`);
                    const existing = lotGrouped.get(key);
                    if (!existing) {
                        lotGrouped.set(key, {
                            id: row.id,
                            lot_id: row.lot_id || key,
                            owner_id: row.owner_id || 'N/A',
                            company_id: row.company_id,
                            status: row.status,
                            created_at: row.created_at,
                            qty: 1
                        });
                    } else {
                        existing.qty += 1;
                    }
                }

                return res.status(200).json({
                    success: true,
                    pending_licenses: licRes.data || [],
                    pending_validity: valRes.data || [],
                    pending_lots: Array.from(lotGrouped.values())
                });
            }

            case 'fetch_supervisors_and_accounts': {
                const { data, error } = await supabaseServer
                    .from('accounts_master')
                    .select('id, company_id, user_id, composite_user_id, role, status, request_type, lot_id, owner_id, buyer_name, buyer_mobile, buyer_email, coupon_code, wallet_balance, validity_days, upline_id, created_at, user_name, activated_at, validity_expires_at, pending_validity_days, validity_approval_status, token_version, session_revoked_at')
                    .eq('company_id', String(targetCid))
                    .order('id', { ascending: true });

                if (error) throw error;
                return res.status(200).json({ success: true, accounts: data || [] });
            }

            case 'decide_pending_approval': {
                const approvalType = String(srcPayload.approval_type || '').trim();
                const decision = String(srcPayload.decision || 'Approved').trim() === 'Rejected' ? 'Rejected' : 'Approved';
                const requestId = toPositiveInt(srcPayload.request_id);
                const compUid = String(srcPayload.composite_user_id || '').trim();
                const lotId = String(srcPayload.lot_id || '').trim();

                if (approvalType === 'lot') {
                    const result = await decideLotApproval(
                        { lot_id: lotId, request_id: requestId, decision },
                        targetCid,
                        isSuper
                    );
                    return res.status(200).json({ success: true, decision, data: result });
                }

                if (approvalType === 'validity') {
                    if (!requestId) {
                        return res.status(400).json({ success: false, message: 'Validity Request ID প্রয়োজন।' });
                    }

                    if (decision === 'Rejected') {
                        let rejQuery = supabaseServer
                            .from('validity_extension_requests')
                            .update({ status: 'Rejected' })
                            .eq('id', requestId);
                        if (!isSuper) rejQuery = rejQuery.eq('company_id', valCompanyFilter);

                        const { data: reqRow, error: rejErr } = await rejQuery.select().single();
                        if (rejErr || !reqRow) {
                            return res.status(404).json({ success: false, message: 'Validity request not found in scope.' });
                        }

                        if (reqRow.composite_user_id) {
                            await supabaseServer
                                .from('accounts_master')
                                .update({ pending_validity_days: 0, validity_approval_status: 'Rejected' })
                                .eq('composite_user_id', reqRow.composite_user_id);
                        }
                        return res.status(200).json({ success: true, decision: 'Rejected', data: reqRow });
                    }

                    const { data, error } = await supabaseServer.rpc('approve_validity_extension', {
                        p_request_id: requestId,
                        p_company_id: Number(targetCid) || targetCid,
                        p_is_super_admin: isSuper
                    });
                    if (error) {
                        const fallbackRow = await applyValidityExtensionDirect(requestId, targetCid, isSuper);
                        return res.status(200).json({ success: true, decision: 'Approved', approved: fallbackRow });
                    }
                    return res.status(200).json({
                        success: true,
                        decision: 'Approved',
                        approved: Array.isArray(data) ? data[0] : data
                    });
                }

                const updatedAccount = await approveSingleLicenseRequest(
                    { request_id: requestId || null, composite_user_id: compUid, decision },
                    targetCid,
                    isSuper
                );
                const { password: _omitPw, ...safeAcc } = updatedAccount || {};
                return res.status(200).json({ success: true, decision, data: safeAcc });
            }

            default:
                return res.status(400).json({ success: false, message: 'Invalid approval proxy action.' });
        }
    } catch (error) {
        console.error('[APPROVAL PROXY ERROR]:', error);
        return res.status(500).json({ success: false, message: error?.message || 'Internal server error.' });
    }
}
