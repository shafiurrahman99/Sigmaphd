import crypto from 'crypto';
import { parsePaymentSms, normalizeMobile } from './parser-sms.js';

const DEFINED_RECEIVERS = {
  bkash: normalizeMobile(process.env.RECEIVER_BKASH || '01818589423'),
  nagad: normalizeMobile(process.env.RECEIVER_NAGAD || '01818589423'),
  rocket: normalizeMobile(process.env.RECEIVER_ROCKET || '01818589423')
};

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getLastThreeDigits(val) {
  if (!val) return '';
  const digits = String(val).replace(/\D/g, '');
  return digits.length >= 3 ? digits.slice(-3) : '';
}

function isStrictSenderMatch(storedSender, candidateSender) {
  if (!storedSender || !candidateSender) return false;

  const storedMasked = storedSender.includes('*');
  const candidateMasked = candidateSender.includes('*');

  if (!storedMasked && !candidateMasked) {
    return storedSender === candidateSender;
  }

  const storedLast3 = getLastThreeDigits(storedSender);
  const candidateLast3 = getLastThreeDigits(candidateSender);

  return storedLast3.length === 3 && candidateLast3.length === 3 && storedLast3 === candidateLast3;
}

export async function handleManualSmsWebhook(req, res, dbOrPool) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const secret = req.headers['x-webhook-secret'];
  const expectedSecret = process.env.SMS_WEBHOOK_SECRET || '';
  if (!expectedSecret || !timingSafeEqualStr(String(secret || ''), expectedSecret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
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

  const effectiveRole =
    body.role === 'receiver' || body.role === 'sender'
      ? body.role
      : parsed.matched
        ? parsed.role
        : 'sender';

  const paymentMethod =
    body.payment_method || body.sender || (parsed.matched ? parsed.payment_method : 'bkash');

  const trxId = String(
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

  if (!trxId || !Number.isFinite(amount)) {
    return res.status(400).json({
      ok: false,
      error: parsed.reason || 'Valid trx_id and amount are required'
    });
  }

  const effectiveSender =
    normalizeMobile(
      body.senderAccount ||
        body.sender_account ||
        body.dbFields?.sender_account ||
        (parsed.matched ? parsed.sender_account : '')
    ) || null;

  const expectedReceiver = DEFINED_RECEIVERS[paymentMethod];
  const effectiveReceiver =
    normalizeMobile(
      body.receiverAccount ||
        body.receiver_account ||
        body.dbFields?.receiver_account ||
        (parsed.matched ? parsed.receiver_account : '')
    ) ||
    expectedReceiver ||
    null;

  const date =
    body.date ||
    (effectiveRole === 'receiver' ? body.receiving_date : body.sending_date) ||
    (parsed.matched ? parsed.date : null);

  const time =
    body.time ||
    (effectiveRole === 'receiver' ? body.receiving_time : body.sending_time) ||
    (parsed.matched ? parsed.time : null);

  if (
    expectedReceiver &&
    effectiveReceiver &&
    !effectiveReceiver.includes('*') &&
    effectiveReceiver !== expectedReceiver
  ) {
    return res.status(200).json({
      ok: true,
      trx_id: trxId,
      status: 'not_matched',
      notice: 'Not Matched — রিসিভার অ্যাকাউন্ট নির্ধারিত নাম্বারের সাথে মিলেনি।'
    });
  }

  const usePool = typeof dbOrPool?.connect === 'function';
  const client = usePool ? await dbOrPool.connect() : dbOrPool;

  try {
    if (usePool) await client.query('BEGIN');

    const lockRes = await client.query(
      `SELECT * FROM payment_verifications
       WHERE payment_method = $1 AND trx_id = $2
       FOR UPDATE`,
      [paymentMethod, trxId]
    );

    if (lockRes.rows.length === 0) {
      const isSender = effectiveRole === 'sender';
      const initialStatus = isSender ? 'wait_for_admin_approval' : 'wait_for_user_message';

      await client.query(
        `INSERT INTO payment_verifications (
          payment_method, trx_id, sender_account, receiver_account, amount,
          sending_date, sending_time, receiving_date, receiving_time,
          sender_submitted, receiver_submitted, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          paymentMethod,
          trxId,
          effectiveSender,
          effectiveReceiver,
          amount,
          isSender ? date : null,
          isSender ? time : null,
          isSender ? null : date,
          isSender ? null : time,
          isSender,
          !isSender,
          initialStatus
        ]
      );

      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: trxId,
        status: initialStatus,
        notice: isSender ? 'Wait for Admin Approval' : 'Wait for Your Transaction Message'
      });
    }

    const row = lockRes.rows[0];

    if (row.status === 'verified') {
      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: trxId,
        status: 'duplicate',
        notice: 'Duplicate — এই TrxID ইতিমধ্যে ভেরিফাই করা হয়েছে।'
      });
    }

    const amountMatches = Number(row.amount) === Number(amount);
    const senderMatches =
      !effectiveSender || !row.sender_account
        ? true
        : isStrictSenderMatch(row.sender_account, effectiveSender);
    const receiverMatches =
      !effectiveReceiver ||
      effectiveReceiver.includes('*') ||
      !row.receiver_account ||
      row.receiver_account === effectiveReceiver;

    if (!amountMatches || !senderMatches || !receiverMatches) {
      const reason = !amountMatches
        ? 'Amount mismatch'
        : !senderMatches
          ? 'Sender account mismatch'
          : 'Receiver account mismatch';

      await client.query(
        `UPDATE payment_verifications
         SET status = 'not_matched',
             sender_submitted = CASE WHEN $1 = 'sender' THEN TRUE ELSE sender_submitted END,
             receiver_submitted = CASE WHEN $1 = 'receiver' THEN TRUE ELSE receiver_submitted END
         WHERE id = $2`,
        [effectiveRole, row.id]
      );

      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: trxId,
        status: 'not_matched',
        notice: `Not Matched — ${reason}`
      });
    }

    const nextSenderSubmitted = Boolean(row.sender_submitted) || effectiveRole === 'sender';
    const nextReceiverSubmitted = Boolean(row.receiver_submitted) || effectiveRole === 'receiver';
    const canVerify = nextSenderSubmitted && nextReceiverSubmitted;
    const nextStatus = canVerify
      ? 'verified'
      : effectiveRole === 'sender'
        ? 'wait_for_admin_approval'
        : 'wait_for_user_message';

    const resolvedSender =
      effectiveSender && (!row.sender_account || (row.sender_account.includes('*') && !effectiveSender.includes('*')))
        ? effectiveSender
        : row.sender_account;

    await client.query(
      `UPDATE payment_verifications
       SET sender_account = $1,
           receiver_account = COALESCE($2, receiver_account),
           sending_date = CASE WHEN $3 = 'sender' THEN COALESCE($4, sending_date) ELSE sending_date END,
           sending_time = CASE WHEN $3 = 'sender' THEN COALESCE($5, sending_time) ELSE sending_time END,
           receiving_date = CASE WHEN $3 = 'receiver' THEN COALESCE($4, receiving_date) ELSE receiving_date END,
           receiving_time = CASE WHEN $3 = 'receiver' THEN COALESCE($5, receiving_time) ELSE receiving_time END,
           sender_submitted = $6,
           receiver_submitted = $7,
           status = $8,
           verified_at = CASE WHEN $8 = 'verified' THEN NOW() ELSE verified_at END
       WHERE id = $9`,
      [
        resolvedSender,
        effectiveReceiver,
        effectiveRole,
        date,
        time,
        nextSenderSubmitted,
        nextReceiverSubmitted,
        nextStatus,
        row.id
      ]
    );

    if (usePool) await client.query('COMMIT');
    return res.status(200).json({
      ok: true,
      trx_id: trxId,
      status: nextStatus,
      notice:
        nextStatus === 'verified'
          ? 'Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।'
          : nextStatus === 'wait_for_admin_approval'
            ? 'Wait for Admin Approval'
            : 'Wait for Your Transaction Message'
    });
  } catch (err) {
    if (usePool) await client.query('ROLLBACK');
    console.error('Manual SMS webhook error:', err);
    return res.status(500).json({
      ok: false,
      error: 'Database transaction failed',
      detail: err?.message || null
    });
  } finally {
    if (usePool) client.release();
  }
}
