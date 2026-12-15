import crypto from 'crypto';
import { parsePaymentSms, normalizeMobile } from '../lib/payment-sms-parser.js';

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

  // ১. উভয় নাম্বারই আনমাস্ক হলে পুরো নাম্বার হুবহু মিলতে হবে
  if (!storedMasked && !candidateMasked) {
    return storedSender === candidateSender;
  }

  // ২. মাস্কড নাম্বার হলে (যেমন ***650) ঠিক লাস্ট ৩ ডিজিট মিলবে
  const storedLast3 = getLastThreeDigits(storedSender);
  const candidateLast3 = getLastThreeDigits(candidateSender);

  return storedLast3.length === 3 && candidateLast3.length === 3 && storedLast3 === candidateLast3;
}

export async function handlePaymentWebhook(req, res, dbOrPool) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const secret = req.headers['x-webhook-secret'];
  const expectedSecret = process.env.SMS_WEBHOOK_SECRET || '';
  if (!expectedSecret || !timingSafeEqualStr(String(secret || ''), expectedSecret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  const body = req.body || {};
  const parsed = parsePaymentSms({
    senderId: body.sender || body.senderId || body.from || '',
    message: body.message || body.sms || body.text || '',
    fallbackReceiver: body.receiverAccount || body.receiver_account || ''
  });

  if (!parsed.matched) {
    return res.status(200).json({ ok: false, ignored: true, reason: parsed.reason });
  }

  const role = body.role === 'receiver' || body.role === 'sender' ? body.role : parsed.role;
  const expectedReceiver = DEFINED_RECEIVERS[parsed.payment_method];
  const effectiveReceiver =
    normalizeMobile(body.receiverAccount || body.receiver_account) ||
    parsed.receiver_account ||
    expectedReceiver;

  // রিসিভারের ক্ষেত্রে সেন্ডার নাম্বার না থাকলে মাস্কড বা fallback রাখা যাবে; সেন্ডারের ক্ষেত্রে sender_account দরকার
  const effectiveSender =
    normalizeMobile(body.senderAccount || body.sender_account) ||
    parsed.sender_account ||
    (role === 'receiver' ? 'UNKNOWN_SENDER' : '');

  if (role !== 'receiver' && !effectiveSender) {
    return res.status(400).json({
      ok: false,
      error: 'Missing sender_account'
    });
  }

  if (
    expectedReceiver &&
    effectiveReceiver &&
    !effectiveReceiver.includes('*') &&
    effectiveReceiver !== expectedReceiver
  ) {
    return res.status(200).json({
      ok: true,
      trx_id: parsed.trx_id,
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
      [parsed.payment_method, parsed.trx_id]
    );

    // ১. আগে থেকে কোনো রো না থাকলে -> ১টি নতুন রো তৈরি হবে
    if (lockRes.rows.length === 0) {
      const isSender = role === 'sender';
      const initialStatus = isSender ? 'wait_for_admin_approval' : 'wait_for_user_message';

      await client.query(
        `INSERT INTO payment_verifications (
          payment_method, trx_id, sender_account, receiver_account, amount,
          sending_date, sending_time, receiving_date, receiving_time,
          sender_submitted, receiver_submitted, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          parsed.payment_method,
          parsed.trx_id,
          effectiveSender,
          effectiveReceiver,
          parsed.amount,
          isSender ? parsed.date : null,
          isSender ? parsed.time : null,
          isSender ? null : parsed.date,
          isSender ? null : parsed.time,
          isSender,
          !isSender,
          initialStatus
        ]
      );

      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: parsed.trx_id,
        status: initialStatus,
        notice: isSender ? 'Wait for Admin Approval' : 'Wait for Your Transaction Message'
      });
    }

    // ২. রো আগে থেকেই থাকলে -> ওই একই রো চেক ও আপডেট হবে
    const row = lockRes.rows[0];

    if (row.status === 'verified') {
      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: parsed.trx_id,
        status: 'duplicate',
        notice: 'Duplicate — এই TrxID ইতিমধ্যে ভেরিফাই করা হয়েছে।'
      });
    }

    const amountMatches = Number(row.amount) === Number(parsed.amount);
    const senderMatches =
      role === 'receiver' && effectiveSender === 'UNKNOWN_SENDER'
        ? true
        : isStrictSenderMatch(row.sender_account, effectiveSender);
    const receiverMatches =
      !effectiveReceiver ||
      effectiveReceiver.includes('*') ||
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
        [role, row.id]
      );

      if (usePool) await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        trx_id: parsed.trx_id,
        status: 'not_matched',
        notice: `Not Matched — ${reason}`
      });
    }

    const nextSenderSubmitted = row.sender_submitted || role === 'sender';
    const nextReceiverSubmitted = row.receiver_submitted || role === 'receiver';
    const canVerify = nextSenderSubmitted && nextReceiverSubmitted;
    const nextStatus = canVerify
      ? 'verified'
      : role === 'sender'
        ? 'wait_for_admin_approval'
        : 'wait_for_user_message';

    // আনমাস্ক নাম্বার পেলে সেটি রো-তে সংরক্ষণ করা হবে
    const resolvedSender =
      effectiveSender !== 'UNKNOWN_SENDER' &&
      (!row.sender_account || (row.sender_account.includes('*') && !effectiveSender.includes('*')))
        ? effectiveSender
        : row.sender_account;

    await client.query(
      `UPDATE payment_verifications
       SET sender_account = $1,
           receiver_account = COALESCE($2, receiver_account),
           sending_date = CASE WHEN $3 = 'sender' THEN $4 ELSE sending_date END,
           sending_time = CASE WHEN $3 = 'sender' THEN $5 ELSE sending_time END,
           receiving_date = CASE WHEN $3 = 'receiver' THEN $4 ELSE receiving_date END,
           receiving_time = CASE WHEN $3 = 'receiver' THEN $5 ELSE receiving_time END,
           sender_submitted = $6,
           receiver_submitted = $7,
           status = $8,
           verified_at = CASE WHEN $8 = 'verified' THEN NOW() ELSE verified_at END
       WHERE id = $9`,
      [
        resolvedSender,
        effectiveReceiver,
        role,
        parsed.date,
        parsed.time,
        nextSenderSubmitted,
        nextReceiverSubmitted,
        nextStatus,
        row.id
      ]
    );

    if (usePool) await client.query('COMMIT');
    return res.status(200).json({
      ok: true,
      trx_id: parsed.trx_id,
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
    console.error('Payment webhook transaction error:', err);
    return res.status(500).json({ ok: false, error: 'Database transaction failed' });
  } finally {
    if (usePool) client.release();
  }
}
