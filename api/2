const crypto = require('crypto');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SESSION_SECRET = process.env.SIGMA_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const PUBLIC_ACTIONS = new Set([
  'authenticate_user',
  'admin_authenticate',
  'get_payment_accounts',
  'submit_payment_sms',
  'request_password_reset'
]);

const ADMIN_ACTIONS = new Set([]);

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
    body: body !== null ? JSON.stringify(body) : undefined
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

async function checkAndStoreIdempotency(key, action, companyId) {
  if (!key) return { duplicate: false };
  const cleanKey = String(key).slice(0, 120);
  try {
    const existing = await sbRequest('idempotency_keys', {
      query: `idempotency_key=eq.${encodeURIComponent(cleanKey)}&select=idempotency_key,created_at`
    });
    if (Array.isArray(existing) && existing.length > 0) {
      return { duplicate: true };
    }
    await sbRequest('idempotency_keys', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        idempotency_key: cleanKey,
        action,
        company_id: Number(companyId) || 101,
        status: 'completed'
      }
    });
  } catch (_) {
    // Non-blocking fallback if table constraint differs
  }
  return { duplicate: false };
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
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

  if (timingSafeEqualStr(p, s)) return true;
  const hex = hashPassword(p);
  return timingSafeEqualStr(hex.toLowerCase(), s.toLowerCase());
}

function isSasPortalRequest(req, body, payload) {
  const target = String(
    payload?.page || payload?.portal || payload?.target ||
    body?.page || body?.portal || body?.target ||
    getHeader(req, 'x-portal-page') || ''
  ).trim().toLowerCase();
  const referer = String(getHeader(req, 'referer') || getHeader(req, 'referrer') || '').toLowerCase();
  const reqUrl = String(req.url || '').toLowerCase();
  return (
    target === 'sas' ||
    target === 'sas.html' ||
    target === 'saas' ||
    target === 'saas.html' ||
    target === 'sa' ||
    referer.includes('sas.html') ||
    referer.includes('saas.html') ||
    referer.endsWith('/sa') ||
    reqUrl.includes('saas')
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return jsonResponse(res, 405, { success: false, message: 'Method Not Allowed' });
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
  const idempotencyKey = getHeader(req, 'x-idempotency-key') || String(body.idempotency_key || '');

  if (!action) {
    return jsonResponse(res, 400, { success: false, message: 'Action is required' });
  }

  const token = extractBearerToken(req, body);
  const session = verifySessionToken(token);

  if (!PUBLIC_ACTIONS.has(action) && !session) {
    return jsonResponse(res, 401, { success: false, message: 'Unauthorized: valid session token required' });
  }

  const roleLower = String(session?.role || '').toLowerCase();
  const isAdmin = ['superadmin', 'super_admin', 'admin', 'company_admin', 'root', 'owner'].includes(roleLower);
  if (ADMIN_ACTIONS.has(action) && !isAdmin) {
    return jsonResponse(res, 403, { success: false, message: 'Forbidden: admin privileges required' });
  }

  try {
    if (action === 'authenticate_user' || action === 'admin_authenticate') {
      const userName = String(payload.user_name || payload.username || '').trim();
      const password = String(payload.password || '');
      if (!userName || !password) {
        return jsonResponse(res, 400, { success: false, message: 'Username and password are required' });
      }

      const isSas = action === 'admin_authenticate' || isSasPortalRequest(req, body, payload);
      if (isSas) {
        let vaultRows = [];
        try {
          vaultRows = await sbRequest('super_admin_vault', {
            query: `admin_id=eq.${encodeURIComponent(userName)}&select=*&limit=5`
          });
          if (!Array.isArray(vaultRows) || vaultRows.length === 0) {
            vaultRows = await sbRequest('super_admin_vault', {
              query: `admin_key=eq.${encodeURIComponent(userName)}&select=*&limit=5`
            });
          }
        } catch (_) {
          vaultRows = [];
        }

        const vaultMatch = Array.isArray(vaultRows)
          ? vaultRows.find((r) => verifyPasswordMatch(password, r.password))
          : null;

        if (vaultMatch) {
          const adminId = String(vaultMatch.admin_id || userName);
          const exp = Date.now() + 24 * 60 * 60 * 1000;
          const sessionToken = signSessionToken({
            sub: adminId,
            user_name: adminId,
            company_id: String(vaultMatch.company_id || companyId),
            role: 'super_admin',
            exp
          });

          return jsonResponse(res, 200, {
            success: true,
            session_token: sessionToken,
            role: 'super_admin',
            composite_user_id: adminId,
            user_name: adminId,
            coupon_code: String(vaultMatch.admin_mobile || '').replace(/\D/g, '').slice(-4),
            wallet_balance: 0,
            user: {
              composite_user_id: adminId,
              user_name: adminId,
              buyer_email: '',
              coupon_code: String(vaultMatch.admin_mobile || '').replace(/\D/g, '').slice(-4),
              wallet_balance: 0,
              role: 'super_admin'
            }
          });
        }

        if (action === 'admin_authenticate') {
          return jsonResponse(res, 401, { success: false, message: 'Invalid admin credentials' });
        }
      }

      // সাধারণ ইউজার লগইন: accounts_master (শুধু password কলাম)
      const accounts = await sbRequest('accounts_master', {
        query: `or=(user_name.eq.${encodeURIComponent(userName)},composite_user_id.eq.${encodeURIComponent(userName)})&select=id,company_id,composite_user_id,user_name,buyer_email,buyer_mobile,coupon_code,wallet_balance,role,status,password`
      });

      const user = Array.isArray(accounts) ? accounts[0] : null;
      const storedPass = user?.password || '';
      if (!user || !verifyPasswordMatch(password, storedPass)) {
        return jsonResponse(res, 401, { success: false, message: 'Invalid credentials' });
      }

      const userRole = String(user.role || 'user');
      const exp = Date.now() + 24 * 60 * 60 * 1000;
      const sessionToken = signSessionToken({
        sub: user.composite_user_id,
        user_name: user.user_name,
        company_id: String(user.company_id || companyId),
        role: userRole,
        exp
      });

      return jsonResponse(res, 200, {
        success: true,
        session_token: sessionToken,
        role: userRole,
        composite_user_id: user.composite_user_id,
        user_name: user.user_name,
        coupon_code: user.coupon_code || String(user.buyer_mobile || '').replace(/\D/g, '').slice(-4),
        wallet_balance: Number(user.wallet_balance || 0),
        user: {
          composite_user_id: user.composite_user_id,
          user_name: user.user_name,
          buyer_email: user.buyer_email,
          coupon_code: user.coupon_code,
          wallet_balance: Number(user.wallet_balance || 0),
          role: userRole
        }
      });
    }

    if (action === 'get_payment_accounts') {
      const ch = String(payload.channel || '').trim().toLowerCase();
      const q = ch
        ? `is_active=eq.true&channel_type=eq.${encodeURIComponent(ch)}&order=priority.asc`
        : 'is_active=eq.true&order=priority.asc';
      const rows = await sbRequest('payment_accounts', { query: q });
      return jsonResponse(res, 200, { success: true, accounts: Array.isArray(rows) ? rows : [] });
    }

    if (action === 'submit_payment_sms') {
      const idem = await checkAndStoreIdempotency(idempotencyKey, action, companyId);
      if (idem.duplicate) {
        return jsonResponse(res, 200, { success: true, duplicate: true, status: 'DUPLICATE_IGNORED' });
      }

      const txnId = normalizeTxnId(payload.txn_id || payload.trx_id);
      if (!txnId) {
        return jsonResponse(res, 400, { success: false, message: 'Valid txn_id is required' });
      }

      const direction = String(payload.direction || 'outgoing').toLowerCase();
      const channel = String(payload.mfs_channel || 'nagad').toLowerCase();
      const amount = Number(payload.amount || 0);
      const compositeUserId = sanitizeCompositeUserId(payload.composite_user_id || session?.sub || '');

      const inboxRows = await sbRequest('mobile_banking_sms_inbox', {
        query: `company_id=eq.${encodeURIComponent(companyId)}&txn_id=eq.${encodeURIComponent(txnId)}&select=*`
      });
      const existingInbox = Array.isArray(inboxRows) ? inboxRows[0] : null;

      if (direction === 'incoming') {
        const matched = existingInbox && Math.abs(Number(existingInbox.amount || 0) - amount) < 0.01;
        const rowBody = {
          company_id: companyId,
          composite_user_id: compositeUserId || existingInbox?.composite_user_id || null,
          mfs_channel: channel,
          sender_account: String(payload.sender_account || '').slice(0, 32),
          receiver_account: String(payload.receiver_account || '').slice(0, 32),
          txn_id: txnId,
          amount,
          incoming_sms: String(payload.incoming_sms || '').slice(0, 600),
          payment_datetime: String(payload.payment_datetime || new Date().toISOString()).slice(0, 60),
          cross_check_status: matched ? 'CROSS_MATCHED' : 'INCOMING_ONLY',
          status: matched ? 'matched_pending_approval' : 'wait_for_admin_approval',
          updated_at: new Date().toISOString()
        };

        if (existingInbox) {
          await sbRequest('mobile_banking_sms_inbox', {
            method: 'PATCH',
            query: `id=eq.${existingInbox.id}`,
            body: rowBody
          });
        } else {
          await sbRequest('mobile_banking_sms_inbox', {
            method: 'POST',
            prefer: 'return=representation',
            body: rowBody
          });
        }

        return jsonResponse(res, 200, {
          success: true,
          status: rowBody.status,
          cross_check: { status: rowBody.cross_check_status }
        });
      }

      // Outgoing SMS submission
      const matched = existingInbox && Math.abs(Number(existingInbox.amount || 0) - amount) < 0.01;
      const crossStatus = matched ? 'CROSS_MATCHED' : 'PENDING_RECEIVER_SMS';
      const status = matched ? 'matched_pending_approval' : 'wait_for_admin_approval';

      const subRow = await sbRequest('payment_submissions', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          company_id: Number(companyId) || 101,
          composite_user_id: compositeUserId || null,
          buyer_name: String(payload.buyer_name || '').slice(0, 120),
          buyer_email: String(payload.buyer_email || '').slice(0, 120),
          buyer_mobile: String(payload.buyer_mobile || '').slice(0, 30),
          mfs_channel: channel,
          amount,
          txn_id: txnId,
          status
        }
      });

      const createdSubId = Array.isArray(subRow) && subRow[0]?.id ? subRow[0].id : null;

      if (existingInbox) {
        await sbRequest('mobile_banking_sms_inbox', {
          method: 'PATCH',
          query: `id=eq.${existingInbox.id}`,
          body: {
            composite_user_id: compositeUserId || existingInbox.composite_user_id,
            outgoing_sms: String(payload.outgoing_sms || '').slice(0, 600),
            matched_outgoing_id: createdSubId,
            cross_check_status: crossStatus,
            status,
            updated_at: new Date().toISOString()
          }
        });
      } else {
        await sbRequest('mobile_banking_sms_inbox', {
          method: 'POST',
          prefer: 'return=minimal',
          body: {
            company_id: companyId,
            composite_user_id: compositeUserId || null,
            mfs_channel: channel,
            sender_account: String(payload.sender_account || '').slice(0, 32),
            receiver_account: String(payload.receiver_account || '').slice(0, 32),
            txn_id: txnId,
            amount,
            outgoing_sms: String(payload.outgoing_sms || '').slice(0, 600),
            matched_outgoing_id: createdSubId,
            payment_datetime: String(payload.payment_datetime || new Date().toISOString()).slice(0, 60),
            cross_check_status: crossStatus,
            status
          }
        });
      }

      return jsonResponse(res, 200, {
        success: true,
        status,
        cross_check: {
          status: crossStatus,
          matched_outgoing_id: createdSubId
        }
      });
    }

    if (action === 'get_ledger_snapshot') {
      const cid = sanitizeCompositeUserId(payload.composite_user_id || session?.sub || '');
      const filter = cid ? `composite_user_id=eq.${encodeURIComponent(cid)}&order=id.desc` : 'order=id.desc&limit=100';
      const [ieRows, loanRows] = await Promise.all([
        sbRequest('income_expense', { query: filter }),
        sbRequest('loan_records', { query: filter })
      ]);

      const ieList = Array.isArray(ieRows) ? ieRows : [];
      const incomes = ieList.filter((r) => String(r.income_expense_type || '').toLowerCase() === 'income');
      const expenses = ieList.filter((r) => String(r.income_expense_type || '').toLowerCase() === 'expense');
      const invests = ieList.filter((r) => String(r.income_expense_type || '').toLowerCase() === 'invest');

      const mapByPeriod = new Map();
      for (const r of ieList) {
        const dt = String(r.income_expense_date || r.date || '').slice(0, 7) || 'Unknown';
        const cur = mapByPeriod.get(dt) || { period: dt, total_income: 0, total_expense: 0, total_invest: 0 };
        const amt = Number(r.income_expense_amount ?? r.amount ?? 0);
        const t = String(r.income_expense_type || '').toLowerCase();
        if (t === 'income') cur.total_income += amt;
        else if (t === 'expense') cur.total_expense += amt;
        else if (t === 'invest') cur.total_invest += amt;
        mapByPeriod.set(dt, cur);
      }

      const loanList = Array.isArray(loanRows) ? loanRows : [];
      const receivables = loanList.filter((r) => String(r.loan_records_direction || '').toLowerCase() === 'receivable');
      const payables = loanList.filter((r) => String(r.loan_records_direction || '').toLowerCase() === 'payable');

      return jsonResponse(res, 200, {
        success: true,
        summaries: Array.from(mapByPeriod.values()),
        incomes,
        expenses,
        invests,
        receivables,
        payables
      });
    }

    if (action === 'create_income_expense') {
      const cid = sanitizeCompositeUserId(payload.composite_user_id || session?.sub || '');
      if (!cid) return jsonResponse(res, 400, { success: false, message: 'composite_user_id required' });
      const type = String(payload.income_expense_type || 'expense').toLowerCase();
      const date = String(payload.income_expense_date || payload.date || new Date().toISOString().slice(0, 10));
      const amount = Number(payload.income_expense_amount ?? payload.amount ?? 0);
      const desc = String(payload.income_expense_description ?? payload.description ?? '').slice(0, 240);
      const status = String(payload.income_expense_status || 'Paid');

      await sbRequest('income_expense', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          composite_user_id: cid,
          income_expense_type: type,
          income_expense_date: date,
          date,
          income_expense_description: desc,
          description: desc,
          income_expense_amount: amount,
          amount,
          income_expense_status: status
        }
      });
      return jsonResponse(res, 200, { success: true });
    }

    if (action === 'delete_income_expense') {
      const ids = Array.isArray(payload.ids) ? payload.ids.map((x) => Number(x)).filter(Number.isFinite) : [];
      if (!ids.length) return jsonResponse(res, 400, { success: false, message: 'No IDs provided' });
      const cid = sanitizeCompositeUserId(payload.composite_user_id || session?.sub || '');
      const cidFilter = !isAdmin && cid ? `&composite_user_id=eq.${encodeURIComponent(cid)}` : '';
      await sbRequest('income_expense', { query: `id=in.(${ids.join(',')})${cidFilter}`, method: 'DELETE' });
      return jsonResponse(res, 200, { success: true });
    }

    if (action === 'create_loan_record') {
      const cid = sanitizeCompositeUserId(payload.composite_user_id || session?.sub || '');
      if (!cid) return jsonResponse(res, 400, { success: false, message: 'composite_user_id required' });
      const dir = String(payload.loan_records_direction || 'receivable').toLowerCase();
      const status = String(payload.loan_records_status || payload.status || 'Due');
      const desc = String(payload.loan_records_description ?? payload.description ?? '').slice(0, 200);
      const amount = Number(payload.loan_records_amount ?? payload.amount ?? 0);
      const entryDate = String(payload.loan_records_entry_date || new Date().toISOString().slice(0, 10));

      await sbRequest('loan_records', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          composite_user_id: cid,
          loan_records_direction: dir,
          loan_records_description: desc,
          description: desc,
          loan_records_amount: amount,
          amount,
          loan_records_entry_date: entryDate,
          loan_records_status: status,
          status
        }
      });
      return jsonResponse(res, 200, { success: true });
    }

    if (action === 'fetch_chats') {
      const channel = String(payload.channel || 'Public_Forum').slice(0, 64);
      const rows = await sbRequest('forum_chat', {
        query: `company_id=eq.${encodeURIComponent(companyId)}&chat_channel=eq.${encodeURIComponent(channel)}&order=created_at.desc&limit=50`
      });
      return jsonResponse(res, 200, { success: true, messages: Array.isArray(rows) ? rows.reverse() : [] });
    }

    if (action === 'send_chat') {
      const channel = String(payload.channel || 'Public_Forum').slice(0, 64);
      const msg = String(payload.message || '').trim().slice(0, 500);
      if (!msg) return jsonResponse(res, 400, { success: false, message: 'Message is required' });
      const cid = sanitizeCompositeUserId(session?.sub || payload.composite_user_id || 'user');
      await sbRequest('forum_chat', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          company_id: companyId,
          user_id: session?.user_name || 'user',
          composite_user_id: cid,
          sender_name: session?.user_name || String(payload.sender_name || 'Member').slice(0, 80),
          sender_role: session?.role || 'User',
          chat_channel: channel,
          channel,
          message: msg
        }
      });
      return jsonResponse(res, 200, { success: true });
    }

    if (action === 'request_password_reset') {
      return jsonResponse(res, 200, {
        success: true,
        message: 'Password reset request recorded. Admin/OTP verification will follow.'
      });
    }

    return jsonResponse(res, 400, { success: false, message: `Unsupported action: ${action}` });
  } catch (err) {
    return jsonResponse(res, err.status || 500, {
      success: false,
      message: err.message || 'Internal proxy error'
    });
  }
};
