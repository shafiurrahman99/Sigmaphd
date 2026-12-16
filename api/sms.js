import pg from 'pg';
import { parsePaymentSms, normalizeMobile } from '../lib/parser-sms.js';
import { handlePaymentWebhook } from './payment-webhook-handler.js';

const { Pool } = pg;

const connectionString =
  process.env.DATABASE_URL ||
  process.env.SUPABASE_DB_URL ||
  process.env.SIGMAPHD_DATABASE_URL;

const globalForPg = globalThis;

if (!globalForPg.__pgPaymentPool) {
  globalForPg.__pgPaymentPool = new Pool({
    connectionString,
    ssl: connectionString ? { rejectUnauthorized: false } : undefined,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
}

const pool = globalForPg.__pgPaymentPool;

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

  const rawBody =
    typeof req.body === 'string'
      ? (() => {
          try {
            return JSON.parse(req.body);
          } catch (_) {
            return {};
          }
        })()
      : req.body || {};

  const rawMessage = String(rawBody.message || rawBody.sms || '').trim();

  const parsed = rawMessage
    ? parsePaymentSms({
        senderId: rawBody.senderId || rawBody.sender || rawBody.payment_method || '',
        message: rawMessage,
        role: rawBody.role || '',
        fallbackReceiver: rawBody.receiver_account || rawBody.receiverAccount || '',
        fallbackSender: rawBody.sender_account || rawBody.senderAccount || ''
      })
    : { matched: false };

  const role =
    rawBody.role === 'receiver' || rawBody.role === 'sender'
      ? rawBody.role
      : parsed.matched
        ? parsed.role
        : 'sender';

  const paymentMethod =
    rawBody.payment_method ||
    rawBody.sender ||
    parsed.payment_method ||
    'bkash';

  const senderAccount =
    normalizeMobile(
      rawBody.sender_account ||
        rawBody.senderAccount ||
        rawBody.dbFields?.sender_account ||
        parsed.sender_account ||
        ''
    ) || null;

  const receiverAccount =
    normalizeMobile(
      rawBody.receiver_account ||
        rawBody.receiverAccount ||
        rawBody.dbFields?.receiver_account ||
        parsed.receiver_account ||
        ''
    ) || null;

  const amount =
    rawBody.amount !== undefined && rawBody.amount !== null && rawBody.amount !== ''
      ? Number(String(rawBody.amount).replace(/,/g, ''))
      : parsed.amount ?? null;

  const trxId =
    String(
      rawBody.trx_id ||
        rawBody.trxId ||
        rawBody.dbFields?.trx_id ||
        parsed.trx_id ||
        ''
    )
      .trim()
      .toUpperCase() || null;

  const date =
    rawBody.date ||
    (role === 'receiver' ? rawBody.receiving_date : rawBody.sending_date) ||
    parsed.date ||
    null;

  const time =
    rawBody.time ||
    (role === 'receiver' ? rawBody.receiving_time : rawBody.sending_time) ||
    parsed.time ||
    null;

  if (!trxId || amount === null || !Number.isFinite(amount)) {
    return res.status(400).json({
      ok: false,
      error: 'Valid trx_id and amount are required'
    });
  }

  if (role === 'sender' && !senderAccount) {
    return res.status(400).json({
      ok: false,
      error: 'Sender account is required for sender verification'
    });
  }

  const dbFields = {
    payment_method: paymentMethod,
    trx_id: trxId,
    sender_account: senderAccount,
    receiver_account: receiverAccount,
    amount,
    sending_date: role === 'sender' ? date : null,
    sending_time: role === 'sender' ? time : null,
    receiving_date: role === 'receiver' ? date : null,
    receiving_time: role === 'receiver' ? time : null,
    sender_submitted: role === 'sender',
    receiver_submitted: role === 'receiver',
    status: role === 'sender' ? 'wait_for_admin_approval' : 'wait_for_user_message',
    ...(rawBody.dbFields || {})
  };

  req.headers['x-webhook-secret'] = process.env.SMS_WEBHOOK_SECRET;
  req.body = {
    ...rawBody,
    role,
    sender: paymentMethod,
    payment_method: paymentMethod,
    trx_id: trxId,
    sender_account: senderAccount,
    receiver_account: receiverAccount,
    amount,
    date,
    time,
    message: rawMessage,
    dbFields
  };

  return handlePaymentWebhook(req, res, pool);
}
