import pg from 'pg';
import { parsePaymentSms, normalizeMobile } from './parser-sms.js';

const { Pool } = pg;

const connectionString =
  process.env.DATABASE_URL ||
  process.env.SUPABASE_DB_URL ||
  process.env.SIGMAPHD_DATABASE_URL;

const globalForPg = globalThis;

if (!globalForPg.__pgManualSmsPool) {
  globalForPg.__pgManualSmsPool = new Pool({
    connectionString,
    ssl: connectionString ? { rejectUnauthorized: false } : undefined,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
}

const pool = globalForPg.__pgManualSmsPool;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  if (!connectionString) {
    return res.status(500).json({ ok: false, error: 'Database not configured' });
  }

  if (!process.env.SMS_WEBHOOK_SECRET) {
    return res.status(500).json({ ok: false, error: 'Webhook secret not configured' });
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
    (effectiveRoleTime(role, body, parsed)) ||
    null;

  const isSender = role === 'sender';
  const status = isSender ? 'wait_for_admin_approval' : 'wait_for_user_message';

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT id, sender_account, receiver_account, sending_date, sending_time,
              receiving_date, receiving_time, sender_submitted, receiver_submitted, status
       FROM payment_verifications
       WHERE payment_method = $1 AND trx_id = $2
       FOR UPDATE`,
      [payment_method, trx_id]
    );

    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO payment_verifications (
          payment_method, trx_id, sender_account, receiver_account, amount,
          sending_date, sending_time, receiving_date, receiving_time,
          sender_submitted, receiver_submitted, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          payment_method,
          trx_id,
          sender_account,
          receiver_account,
          amount,
          isSender ? date : null,
          isSender ? time : null,
          isSender ? null : date,
          isSender ? null : time,
          isSender,
          !isSender,
          status
        ]
      );

      await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id,
        status,
        notice: isSender ? 'Wait for Admin Approval' : 'Wait for Your Transaction Message'
      });
    }

    const row = existing.rows[0];
    const nextSenderSubmitted = Boolean(row.sender_submitted) || isSender;
    const nextReceiverSubmitted = Boolean(row.receiver_submitted) || !isSender;
    const nextStatus =
      row.status === 'verified'
        ? 'verified'
        : nextSenderSubmitted && nextReceiverSubmitted
          ? 'verified'
          : status;

    await client.query(
      `UPDATE payment_verifications
       SET sender_account = COALESCE($1, sender_account),
           receiver_account = COALESCE($2, receiver_account),
           sending_date = CASE WHEN $3 = 'sender' THEN COALESCE($4, sending_date) ELSE sending_date END,
           sending_time = CASE WHEN $3 = 'sender' THEN COALESCE($5, sending_time) ELSE sending_time END,
           receiving_date = CASE WHEN $3 = 'receiver' THEN COALESCE($4, receiving_date) ELSE receiving_date END,
           receiving_time = CASE WHEN $3 = 'receiver' THEN COALESCE($5, receiving_time) ELSE receiving_time END,
           sender_submitted = $6,
           receiver_submitted = $7,
           status = $8,
           verified_at = CASE WHEN $8 = 'verified' THEN COALESCE(verified_at, NOW()) ELSE verified_at END
       WHERE id = $9`,
      [
        sender_account,
        receiver_account,
        role,
        date,
        time,
        nextSenderSubmitted,
        nextReceiverSubmitted,
        nextStatus,
        row.id
      ]
    );

    await client.query('COMMIT');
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
    await client.query('ROLLBACK');
    console.error('API_SMS_ERROR:', err);
    return res.status(500).json({
      ok: false,
      error: 'Database transaction failed',
      detail: err?.message || null
    });
  } finally {
    client.release();
  }
}

function effectiveRoleTime(role, body, parsed) {
  return (
    (role === 'receiver' ? body.receiving_time : body.sending_time) ||
    (parsed.matched ? parsed.time : null)
  );
}
