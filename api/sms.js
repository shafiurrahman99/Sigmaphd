import { parsePaymentSms, normalizeMobile } from './parser-sms.js';

function getSupabaseHeaders(serviceKey) {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
}

async function sbSelect(baseUrl, serviceKey, queryString) {
  const res = await fetch(`${baseUrl}/rest/v1/payment_verifications?${queryString}`, {
    method: 'GET',
    headers: getSupabaseHeaders(serviceKey)
  });
  const data = await res.json().catch(() => []);
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `Supabase SELECT failed (${res.status})`);
  }
  return Array.isArray(data) ? data : [];
}

async function sbInsert(baseUrl, serviceKey, rowObj) {
  const res = await fetch(`${baseUrl}/rest/v1/payment_verifications`, {
    method: 'POST',
    headers: getSupabaseHeaders(serviceKey),
    body: JSON.stringify(rowObj)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `Supabase INSERT failed (${res.status})`);
  }
  return Array.isArray(data) ? data[0] : data;
}

async function sbUpdate(baseUrl, serviceKey, id, patchObj) {
  const res = await fetch(`${baseUrl}/rest/v1/payment_verifications?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: getSupabaseHeaders(serviceKey),
    body: JSON.stringify(patchObj)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `Supabase UPDATE failed (${res.status})`);
  }
  return Array.isArray(data) ? data[0] : data;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({
      ok: false,
      error: 'SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not configured'
    });
  }

  const body =
    typeof req.body === 'string'
      ? (() => {
          try {
            return JSON.parse(req.body);
          } catch (_) {
            return {};
          }
        })()
      : req.body || {};

  const parsed = parsePaymentSms({
    senderId: body.sender || body.senderId || body.payment_method || body.from || '',
    message: body.message || body.sms || body.text || '',
    role: body.role || '',
    fallbackReceiver: body.receiverAccount || body.receiver_account || '',
    fallbackSender: body.senderAccount || body.sender_account || ''
  });

  const role =
    body.role === 'receiver' || body.role === 'sender'
      ? body.role
      : parsed.matched
        ? parsed.role
        : 'sender';

  const payment_method =
    body.payment_method || body.sender || (parsed.matched ? parsed.payment_method : 'bkash');

  const trx_id = String(
    body.trx_id || body.trxId || body.dbFields?.trx_id || (parsed.matched ? parsed.trx_id : '')
  )
    .trim()
    .toUpperCase();

  const rawAmount =
    body.amount !== undefined && body.amount !== null && body.amount !== ''
      ? body.amount
      : parsed.matched
        ? parsed.amount
        : null;
  const amount = rawAmount !== null ? Number(String(rawAmount).replace(/,/g, '')) : NaN;

  if (!trx_id || !Number.isFinite(amount)) {
    return res.status(400).json({
      ok: false,
      error: parsed.reason || 'Valid trx_id and amount are required'
    });
  }

  const sender_account =
    normalizeMobile(
      body.senderAccount ||
        body.sender_account ||
        body.dbFields?.sender_account ||
        (parsed.matched ? parsed.sender_account : '')
    ) || null;

  const receiver_account =
    normalizeMobile(
      body.receiverAccount ||
        body.receiver_account ||
        body.dbFields?.receiver_account ||
        (parsed.matched ? parsed.receiver_account : '')
    ) || null;

  const date =
    body.date ||
    (role === 'receiver' ? body.receiving_date : body.sending_date) ||
    (parsed.matched ? parsed.date : null);

  const time =
    body.time ||
    (role === 'receiver' ? body.receiving_time : body.sending_time) ||
    (parsed.matched ? parsed.time : null);

  const isSender = role === 'sender';
  const status = isSender ? 'wait_for_admin_approval' : 'wait_for_user_message';

  try {
    const existingRows = await sbSelect(
      supabaseUrl,
      serviceKey,
      `payment_method=eq.${encodeURIComponent(payment_method)}&trx_id=eq.${encodeURIComponent(trx_id)}&select=*&limit=1`
    );

    if (existingRows.length === 0) {
      await sbInsert(supabaseUrl, serviceKey, {
        payment_method,
        trx_id,
        sender_account,
        receiver_account,
        amount,
        sending_date: isSender ? date : null,
        sending_time: isSender ? time : null,
        receiving_date: isSender ? null : date,
        receiving_time: isSender ? null : time,
        sender_submitted: isSender,
        receiver_submitted: !isSender,
        status
      });

      return res.status(200).json({
        ok: true,
        trx_id,
        status,
        notice: isSender ? 'Wait for Admin Approval' : 'Wait for Your Transaction Message'
      });
    }

    const row = existingRows[0];
    const nextSenderSubmitted = Boolean(row.sender_submitted) || isSender;
    const nextReceiverSubmitted = Boolean(row.receiver_submitted) || !isSender;
    const nextStatus =
      row.status === 'verified'
        ? 'verified'
        : nextSenderSubmitted && nextReceiverSubmitted
          ? 'verified'
          : status;

    await sbUpdate(supabaseUrl, serviceKey, row.id, {
      sender_account: sender_account ?? row.sender_account,
      receiver_account: receiver_account ?? row.receiver_account,
      sending_date: isSender ? (date ?? row.sending_date) : row.sending_date,
      sending_time: isSender ? (time ?? row.sending_time) : row.sending_time,
      receiving_date: !isSender ? (date ?? row.receiving_date) : row.receiving_date,
      receiving_time: !isSender ? (time ?? row.receiving_time) : row.receiving_time,
      sender_submitted: nextSenderSubmitted,
      receiver_submitted: nextReceiverSubmitted,
      status: nextStatus,
      verified_at: nextStatus === 'verified' ? (row.verified_at || new Date().toISOString()) : row.verified_at
    });

    return res.status(200).json({
      ok: true,
      trx_id,
      status: nextStatus,
      notice:
        nextStatus === 'verified'
          ? 'Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।'
          : isSender
            ? 'Wait for Admin Approval'
            : 'Wait for Your Transaction Message'
    });
  } catch (err) {
    console.error('API_SMS_SUPABASE_ERROR:', err);
    return res.status(500).json({
      ok: false,
      error: 'Supabase operation failed',
      detail: err?.message || null
    });
  }
}
