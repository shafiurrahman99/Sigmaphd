const crypto = require('crypto');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SESSION_SECRET = process.env.SIGMA_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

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

function parseMfsSms(rawText) {
  const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
  const channel = /bkash/i.test(raw) ? 'bkash' : /rocket|nexuspay|16216/i.test(raw) ? 'rocket' : 'nagad';
  const senderMatch = raw.match(/\b(?:from|sender|a\/c)\s*[:\-]?\s*['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i);
  const receiverMatch = raw.match(/\b(?:to|uddokta)\s*(?:A\/C\s*[:\-]?\s*)?[:\-]?\s*['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i);
  const amountMatch = raw.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  const trxMatch = raw.match(/\b(?:TxnID|TxnId|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9_-]{5,25})(?=$|\s|BALANCE|TK|BDT)/i);
  const dtMatch = raw.match(/(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}(?:\s+[01]?\d:[0-5]\d(?::[0-5]\d)?(?:\s*(?:AM|PM))?)?)/i);

  return {
    mfs_channel: channel,
    sender_account: senderMatch ? senderMatch[1] : '',
    receiver_account: receiverMatch ? receiverMatch[1] : '',
    amount: amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : 0,
    txn_id: trxMatch ? normalizeTxnId(trxMatch[1]) : '',
    payment_datetime: dtMatch ? dtMatch[1] : ''
  };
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

  const token = extractBearerToken(req, body);
  const session = verifySessionToken(token);
  if (!session) {
    return jsonResponse(res, 401, { success: false, message: 'Unauthorized: Bearer session token required' });
  }
  if (!ADMIN_ROLES.has(String(session.role || '').toLowerCase())) {
    return jsonResponse(res, 403, { success: false, message: 'Forbidden: admin role required' });
  }

  const action = String(body.action || 'list_inbox').trim();
  const companyId = sanitizeCompanyId(body.company_id || body.payload?.company_id || '101');
  const payload = (body.payload && typeof body.payload === 'object') ? body.payload : {};
  const actor = session.user_name || session.sub || 'admin';

  try {
    if (action === 'parse_sms') {
      const parsed = parseMfsSms(payload.raw_sms || payload.incoming_sms || '');
      return jsonResponse(res, 200, { success: true, parsed });
    }

    if (action === 'list_inbox') {
      const rows = await sbRequest('mobile_banking_sms_inbox', {
        query: `company_id=eq.${encodeURIComponent(companyId)}&order=id.desc&limit=100`
      });
      return jsonResponse(res, 200, { success: true, rows: Array.isArray(rows) ? rows : [] });
    }

    if (action === 'ingest_and_crosscheck') {
      const rawSms = String(payload.incoming_sms || payload.raw_sms || '').trim();
      const parsed = parseMfsSms(rawSms);
      const txnId = normalizeTxnId(payload.txn_id || payload.trx_id || parsed.txn_id);
      if (!txnId) {
        return jsonResponse(res, 400, { success: false, message: 'Valid txn_id is required' });
      }

      const amount = Number(payload.amount || parsed.amount || 0);
      const channel = String(payload.mfs_channel || parsed.mfs_channel || 'nagad').toLowerCase();
      const senderAccount = String(payload.sender_account || parsed.sender_account || '').slice(0, 32);
      const receiverAccount = String(payload.receiver_account || parsed.receiver_account || '').slice(0, 32);
      const paymentDatetime = String(payload.payment_datetime || parsed.payment_datetime || new Date().toISOString()).slice(0, 60);

      const existingRows = await sbRequest('mobile_banking_sms_inbox', {
        query: `company_id=eq.${encodeURIComponent(companyId)}&txn_id=eq.${encodeURIComponent(txnId)}`
      });
      const existing = Array.isArray(existingRows) ? existingRows[0] : null;

      const subRows = await sbRequest('payment_submissions', {
        query: `company_id=eq.${encodeURIComponent(companyId)}&txn_id=eq.${encodeURIComponent(txnId)}&order=id.desc&limit=1`
      }).catch(() => []);
      const matchedSub = Array.isArray(subRows) ? subRows[0] : null;

      const amountMatches = matchedSub ? Math.abs(Number(matchedSub.amount || 0) - amount) < 0.01 : false;
      const crossCheckStatus = matchedSub && amountMatches ? 'CROSS_MATCHED' : 'INCOMING_ONLY';
      const crossCheckScore = matchedSub && amountMatches ? 100 : (matchedSub ? 60 : 25);

      const rowBody = {
        company_id: companyId,
        composite_user_id: matchedSub?.composite_user_id || existing?.composite_user_id || null,
        mfs_channel: channel,
        sender_account: senderAccount || existing?.sender_account || null,
        receiver_account: receiverAccount || existing?.receiver_account || null,
        txn_id: txnId,
        amount,
        sms_datetime_raw: paymentDatetime,
        payment_datetime: paymentDatetime,
        incoming_sms: rawSms || existing?.incoming_sms || null,
        matched_outgoing_id: matchedSub?.id || existing?.matched_outgoing_id || null,
        cross_check_status: crossCheckStatus,
        cross_check_score: crossCheckScore,
        source_trusted: true,
        status: matchedSub && amountMatches ? 'matched_pending_approval' : 'wait_for_admin_approval',
        ingested_by: actor,
        updated_at: new Date().toISOString()
      };

      if (existing) {
        await sbRequest('mobile_banking_sms_inbox', {
          method: 'PATCH',
          query: `id=eq.${existing.id}`,
          body: rowBody
        });
      } else {
        await sbRequest('mobile_banking_sms_inbox', {
          method: 'POST',
          prefer: 'return=minimal',
          body: rowBody
        });
      }

      await sbRequest('mobile_banking_sms_logs', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          company_id: Number(companyId) || 101,
          mfs_channel: channel,
          direction: 'incoming',
          txn_id: txnId,
          amount,
          status: rowBody.status,
          actor
        }
      }).catch(() => {});

      return jsonResponse(res, 200, {
        success: true,
        txn_id: txnId,
        status: rowBody.status,
        cross_check: {
          status: crossCheckStatus,
          score: crossCheckScore,
          matched_outgoing_id: rowBody.matched_outgoing_id
        }
      });
    }

    if (action === 'decide_sms') {
      const id = Number(payload.id || 0);
      const txnId = normalizeTxnId(payload.txn_id);
      const decision = String(payload.decision || '').trim();
      if (!['Approved', 'Rejected'].includes(decision)) {
        return jsonResponse(res, 400, { success: false, message: 'Decision must be Approved or Rejected' });
      }
      const filter = id ? `id=eq.${id}` : `company_id=eq.${encodeURIComponent(companyId)}&txn_id=eq.${encodeURIComponent(txnId)}`;
      await sbRequest('mobile_banking_sms_inbox', {
        method: 'PATCH',
        query: filter,
        body: {
          status: decision,
          decided_by: actor,
          decided_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      });
      return jsonResponse(res, 200, { success: true, decision });
    }

    return jsonResponse(res, 400, { success: false, message: `Unsupported SMS inbox action: ${action}` });
  } catch (err) {
    return jsonResponse(res, err.status || 500, {
      success: false,
      message: err.message || 'SMS inbox handler error'
    });
  }
};
