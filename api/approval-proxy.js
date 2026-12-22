const crypto = require('crypto');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SESSION_SECRET = process.env.SIGMA_SESSION_SECRET || process.env.SESSION_SECRET || '';

const ADMIN_ROLES = new Set([
  'superadmin',
  'super_admin',
  'super-admin',
  'admin',
  'company_admin',
  'company-admin',
  'root',
  'owner'
]);

const LOGIN_ACTIONS = new Set(['auth_login', 'admin_login', 'admin_authenticate']);

function jsonResponse(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function getHeader(req, name) {
  const target = name.toLowerCase();
  const headers = req.headers || {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v[0] : String(v || '');
  }
  return '';
}

function extractBearerToken(req, body) {
  const authHeader = getHeader(req, 'authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  const custom = getHeader(req, 'x-sigma-session');
  if (custom) return custom.trim();
  if (body && typeof body.session_token === 'string') return body.session_token.trim();
  return '';
}

function signSessionToken(payloadObj) {
  if (!SESSION_SECRET) return '';
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || !SESSION_SECRET) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function sanitizeCompanyId(raw) {
  const clean = String(raw || '101').replace(/[^0-9]/g, '').slice(0, 10);
  return clean || '101';
}

function normalizeTxnId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/(BALANCE|TK|BDT)$/i, '')
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 40);
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPasswordMatch(plain, stored) {
  if (!plain || !stored) return false;
  const p = String(plain);
  const s = String(stored).trim();

  if (s.startsWith('scrypt:')) {
    const parts = s.split(':');
    if (parts.length === 3) {
      const [, salt, hashHex] = parts;
      if (!salt || !hashHex) return false;
      const expected = Buffer.from(hashHex, 'hex');
      const derived = crypto.scryptSync(p, salt, expected.length || 64);
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    }
    if (parts.length === 6) {
      const [, nStr, rStr, pStr, salt, hashHex] = parts;
      const N = Number(nStr);
      const r = Number(rStr);
      const pCost = Number(pStr);
      if (!N || !r || !pCost || !salt || !hashHex) return false;
      const expected = Buffer.from(hashHex, 'hex');
      const derived = crypto.scryptSync(p, salt, expected.length || 64, { N, r, p: pCost });
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    }
    return false;
  }

  return false;
}

function normalizeDecision(raw) {
  const d = String(raw || '').trim().toLowerCase();
  if (d === 'approved' || d === 'approve') return 'Approved';
  if (d === 'rejected' || d === 'reject') return 'Rejected';
  return '';
}

function toInboxDbStatus(decision) {
  return decision === 'Approved' ? 'APPROVED' : 'REJECTED';
}

async function sbRequest(path, { method = 'GET', query = '', body = null, prefer = '' } = {}) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase server credentials are not configured.');
  }
  const url = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/${path}${query ? `?${query}` : ''}`;
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json'
  };
  if (prefer) headers.Prefer = prefer;

  const resp = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000)
  });
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!resp.ok) {
    const msg = (data && (data.message || data.error)) || `Supabase error (${resp.status})`;
    const err = new Error(msg);
    err.status = resp.status;
    throw err;
  }
  return data;
}

async function writeAuditLog({ companyId, actor, approvalType, targetId, decision, notes }) {
  try {
    await sbRequest('payment_approval_audit_log', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        company_id: Number(companyId) || 101,
        actor: String(actor || 'admin').slice(0, 80),
        approval_type: String(approvalType || '').slice(0, 40),
        target_id: String(targetId || '').slice(0, 80),
        decision: String(decision || '').slice(0, 40),
        notes: String(notes || '').slice(0, 300)
      }
    });
  } catch (_) {}
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return jsonResponse(res, 405, { success: false, message: 'Method Not Allowed' });
  }
  if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    return jsonResponse(res, 500, { success: false, message: 'Server session secret not configured.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) {
      return jsonResponse(res, 400, { success: false, message: 'Invalid JSON body' });
    }
  }
  if (!body || typeof body !== 'object') {
    return jsonResponse(res, 400, { success: false, message: 'Missing request payload' });
  }

  const action = String(body.action || '').trim();
  const companyId = sanitizeCompanyId(body.company_id || body.payload?.company_id || '101');
  const payload = (body.payload && typeof body.payload === 'object') ? body.payload : {};

  if (!action) {
    return jsonResponse(res, 400, { success: false, message: 'Action is required' });
  }

  try {
    if (LOGIN_ACTIONS.has(action)) {
      const username = String(body.username || payload.username || payload.user_name || '').trim();
      const password = String(body.password || payload.password || '');
      if (!username || !password) {
        return jsonResponse(res, 401, { success: false, message: 'Username and password required' });
      }

      let vaultRows = [];
      try {
        vaultRows = await sbRequest('super_admin_vault', {
          query: `admin_id=eq.${encodeURIComponent(username)}&select=*&limit=5`
        });
      } catch (_) {
        vaultRows = [];
      }

      const vaultMatch = Array.isArray(vaultRows)
        ? vaultRows.find((r) => verifyPasswordMatch(password, r.password))
        : null;

      if (vaultMatch) {
        const adminId = String(vaultMatch.admin_id || username);
        const sessionToken = signSessionToken({
          sub: adminId,
          user_name: adminId,
          company_id: String(vaultMatch.company_id || companyId),
          role: 'super_admin',
          exp: Date.now() + 24 * 60 * 60 * 1000
        });

        return jsonResponse(res, 200, {
          success: true,
          session_token: sessionToken,
          role: 'super_admin',
          user_name: adminId
        });
      }

      const accounts = await sbRequest('accounts_master', {
        query: `user_name=eq.${encodeURIComponent(username)}&select=id,company_id,composite_user_id,user_name,role,status,password&limit=1`
      });
      const user = Array.isArray(accounts) ? accounts[0] : null;
      if (!user || !verifyPasswordMatch(password, user.password)) {
        return jsonResponse(res, 401, { success: false, message: 'Invalid admin credentials' });
      }

      const role = String(user.role || 'admin');
      if (!ADMIN_ROLES.has(role.toLowerCase())) {
        return jsonResponse(res, 403, { success: false, message: 'Admin privileges required' });
      }

      const sessionToken = signSessionToken({
        sub: user.composite_user_id,
        user_name: user.user_name,
        company_id: String(user.company_id || companyId),
        role,
        exp: Date.now() + 24 * 60 * 60 * 1000
      });

      return jsonResponse(res, 200, {
        success: true,
        session_token: sessionToken,
        role,
        user_name: user.user_name
      });
    }

    const token = extractBearerToken(req, body);
    const session = verifySessionToken(token);
    if (!session) {
      return jsonResponse(res, 401, { success: false, message: 'Unauthorized: Bearer session token required' });
    }
    if (!ADMIN_ROLES.has(String(session.role || '').toLowerCase())) {
      return jsonResponse(res, 403, { success: false, message: 'Forbidden: admin role required' });
    }

    const actor = session.user_name || session.sub || 'admin';
    const scopedCid = String(session.role || '').toLowerCase() === 'super_admin' || String(session.role || '').toLowerCase() === 'superadmin'
      ? companyId
      : String(session.company_id || companyId);
    const cidFilter = `company_id=eq.${encodeURIComponent(scopedCid)}`;

    if (action === 'get_approval_queues' || action === 'fetch_pending_approvals') {
      const [validity, licenses, lots] = await Promise.all([
        sbRequest('validity_extension_requests', {
          query: `${cidFilter}&status=eq.Admin%20Approval&order=id.desc`
        }).catch(() => []),
        sbRequest('payment_submissions', {
          query: `${cidFilter}&status=in.(wait_for_admin_approval,matched_pending_approval,Pending)&order=id.desc`
        }).catch(() => []),
        sbRequest('lot_approvals', {
          query: `${cidFilter}&status=eq.Lot_Pending&order=id.desc`
        }).catch(() => [])
      ]);

      return jsonResponse(res, 200, {
        success: true,
        validity: Array.isArray(validity) ? validity : [],
        licenses: Array.isArray(licenses) ? licenses : [],
        lots: Array.isArray(lots) ? lots : []
      });
    }

    if (action === 'list_incoming_sms' || action === 'fetch_incoming_sms_inbox') {
      const rows = await sbRequest('mobile_banking_sms_inbox', {
        query: `${cidFilter}&order=id.desc&limit=100`
      }).catch(() => []);
      return jsonResponse(res, 200, {
        success: true,
        rows: Array.isArray(rows) ? rows : []
      });
    }

    if (action === 'decide_approval') {
      const approvalType = String(payload.approval_type || body.approval_type || '').toLowerCase();
      const id = Number(payload.id || body.id || 0);
      const decision = normalizeDecision(payload.decision || body.decision || payload.status);
      if (!id || !decision) {
        return jsonResponse(res, 400, { success: false, message: 'Invalid approval payload' });
      }

      if (approvalType === 'validity') {
        const reqRows = await sbRequest('validity_extension_requests', { query: `id=eq.${id}&${cidFilter}` });
        const reqRow = Array.isArray(reqRows) ? reqRows[0] : null;
        await sbRequest('validity_extension_requests', {
          method: 'PATCH',
          query: `id=eq.${id}&${cidFilter}`,
          body: {
            status: decision,
            approved_at: decision === 'Approved' ? new Date().toISOString() : null
          }
        });
        if (decision === 'Approved' && reqRow?.account_id) {
          const days = Math.max(1, Number(reqRow.days_requested || 30));
          const accRows = await sbRequest('accounts_master', {
            query: `id=eq.${reqRow.account_id}&select=id,validity_expires_at,validity_days`
          });
          const acc = Array.isArray(accRows) ? accRows[0] : null;
          const nowMs = Date.now();
          const curMs = acc?.validity_expires_at ? new Date(acc.validity_expires_at).getTime() : 0;
          const baseMs = Math.max(nowMs, Number.isNaN(curMs) ? 0 : curMs);
          await sbRequest('accounts_master', {
            method: 'PATCH',
            query: `id=eq.${reqRow.account_id}`,
            body: {
              status: 'Active',
              validity_days: Number(acc?.validity_days || 30) + days,
              validity_expires_at: new Date(baseMs + days * 86400000).toISOString(),
              pending_validity_days: 0,
              validity_approval_status: 'Approved'
            }
          });
        }
      } else if (approvalType === 'license') {
        await sbRequest('payment_submissions', {
          method: 'PATCH',
          query: `id=eq.${id}&${cidFilter}`,
          body: { status: decision }
        });
      } else if (approvalType === 'lot') {
        await sbRequest('lot_approvals', {
          method: 'PATCH',
          query: `id=eq.${id}&${cidFilter}`,
          body: {
            status: decision === 'Approved' ? 'In_Stock' : 'Rejected',
            approved_at: decision === 'Approved' ? new Date().toISOString() : null
          }
        });
      } else if (approvalType === 'sms') {
        await sbRequest('mobile_banking_sms_inbox', {
          method: 'PATCH',
          query: `id=eq.${id}&${cidFilter}`,
          body: {
            status: toInboxDbStatus(decision),
            decided_by: actor,
            decided_at: new Date().toISOString()
          }
        });
      } else {
        return jsonResponse(res, 400, { success: false, message: 'Unknown approval_type' });
      }

      await writeAuditLog({ companyId: scopedCid, actor, approvalType, targetId: id, decision });
      return jsonResponse(res, 200, { success: true, approval_type: approvalType, id, decision });
    }

    return jsonResponse(res, 400, { success: false, message: `Unsupported approval action: ${action}` });
  } catch (err) {
    return jsonResponse(res, err.status || 500, {
      success: false,
      message: err.message || 'Approval proxy error'
    });
  }
};
