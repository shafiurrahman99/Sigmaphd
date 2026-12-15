import { parsePaymentSms, normalizeMobile } from '../lib/payment-sms-parser.js';

const DEFINED_RECEIVERS = {
  bkash: normalizeMobile(process.env.RECEIVER_BKASH || '01818589423'),
  nagad: normalizeMobile(process.env.RECEIVER_NAGAD || '01818589423'),
  rocket: normalizeMobile(process.env.RECEIVER_ROCKET || '01818589423')
};

function isSenderMatch(existingSender, incomingSender) {
  if (!existingSender || !incomingSender) return true;
  if (existingSender === incomingSender) return true;

  // Handle masked numbers like "***650" against full numbers like "01712345650"
  if (incomingSender.startsWith('*')) {
    const suffix = incomingSender.replace(/\*/g, '');
    return suffix.length >= 2 && existingSender.endsWith(suffix);
  }
  if (existingSender.startsWith('*')) {
    const suffix = existingSender.replace(/\*/g, '');
    return suffix.length >= 2 && incomingSender.endsWith(suffix);
  }
  return false;
}

export async function handlePaymentWebhook(req, res, db) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const secret = req.headers['x-webhook-secret'];
  if (!process.env.SMS_WEBHOOK_SECRET || secret !== process.env.SMS_WEBHOOK_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  const body = req.body || {};
  const parsed = parsePaymentSms({
    senderId: body.sender || body.senderId || body.from || '',
    message: body.message || body.sms || body.text || '',
    fallbackReceiver: body.receiverAccount || ''
  });

  if (!parsed.matched) {
    return res.status(200).json({ ok: false, ignored: true, reason: parsed.reason });
  }

  const expectedReceiver = DEFINED_RECEIVERS[parsed.payment_method];
  const effectiveReceiver = parsed.receiver_account || expectedReceiver;

  if (
    expectedReceiver &&
    parsed.receiver_account &&
    !parsed.receiver_account.startsWith('*') &&
    parsed.receiver_account !== expectedReceiver
  ) {
    return res.status(200).json({
      ok: true,
      trx_id: parsed.trx_id,
      status: 'not_matched',
      notice: 'Not Matched — রিসিভার অ্যাকাউন্ট নির্ধারিত নাম্বারের সাথে মিলেনি।'
    });
  }

  const existingRes = await db.query(
    `SELECT * FROM payment_verifications
     WHERE payment_method = $1 AND trx_id = $2
     LIMIT 1`,
    [parsed.payment_method, parsed.trx_id]
  );

  // ১. আগে থেকে কোনো রো না থাকলে -> ১টি নতুন রো তৈরি হবে
  if (existingRes.rows.length === 0) {
    if (parsed.role === 'sender') {
      await db.query(
        `INSERT INTO payment_verifications (
          payment_method, trx_id, sender_account, receiver_account, amount,
          sending_date, sending_time, sender_submitted, receiver_submitted, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, FALSE, 'wait_for_admin_approval')`,
        [
          parsed.payment_method,
          parsed.trx_id,
          parsed.sender_account,
          effectiveReceiver,
          parsed.amount,
          parsed.date,
          parsed.time
        ]
      );
      return res.status(200).json({
        ok: true,
        trx_id: parsed.trx_id,
        status: 'wait_for_admin_approval',
        notice: 'Wait for Admin Approval'
      });
    } else {
      await db.query(
        `INSERT INTO payment_verifications (
          payment_method, trx_id, sender_account, receiver_account, amount,
          receiving_date, receiving_time, sender_submitted, receiver_submitted, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, TRUE, 'wait_for_user_message')`,
        [
          parsed.payment_method,
          parsed.trx_id,
          parsed.sender_account,
          effectiveReceiver,
          parsed.amount,
          parsed.date,
          parsed.time
        ]
      );
      return res.status(200).json({
        ok: true,
        trx_id: parsed.trx_id,
        status: 'wait_for_user_message',
        notice: 'Wait for Your Transaction Message'
      });
    }
  }

  // ২. রো আগে থেকেই থাকলে -> ওই একই রো চেক ও আপডেট হবে
  const row = existingRes.rows[0];

  if (row.status === 'verified') {
    return res.status(200).json({
      ok: true,
      trx_id: parsed.trx_id,
      status: 'duplicate',
      notice: 'Duplicate — এই TrxID ইতিমধ্যে ভেরিফাই করা হয়েছে।'
    });
  }

  const amountOk = Number(row.amount) === Number(parsed.amount);
  const senderOk = isSenderMatch(row.sender_account, parsed.sender_account);

  if (!amountOk || !senderOk) {
    await db.query(
      `UPDATE payment_verifications
       SET status = 'not_matched',
           sender_submitted = CASE WHEN $1 = 'sender' THEN TRUE ELSE sender_submitted END,
           receiver_submitted = CASE WHEN $1 = 'receiver' THEN TRUE ELSE receiver_submitted END
       WHERE id = $2`,
      [parsed.role, row.id]
    );
    return res.status(200).json({
      ok: true,
      trx_id: parsed.trx_id,
      status: 'not_matched',
      notice: 'Not Matched — অ্যামাউন্ট বা সেন্ডার নাম্বার মিলেনি।'
    });
  }

  if (parsed.role === 'sender') {
    await db.query(
      `UPDATE payment_verifications
       SET sender_account = COALESCE($1, sender_account),
           receiver_account = COALESCE($2, receiver_account),
           sending_date = $3,
           sending_time = $4,
           sender_submitted = TRUE,
           status = 'verified',
           verified_at = NOW()
       WHERE id = $5`,
      [parsed.sender_account, effectiveReceiver, parsed.date, parsed.time, row.id]
    );
  } else {
    await db.query(
      `UPDATE payment_verifications
       SET sender_account = COALESCE(sender_account, $1),
           receiver_account = COALESCE(receiver_account, $2),
           receiving_date = $3,
           receiving_time = $4,
           receiver_submitted = TRUE,
           status = 'verified',
           verified_at = NOW()
       WHERE id = $5`,
      [parsed.sender_account, effectiveReceiver, parsed.date, parsed.time, row.id]
    );
  }

  return res.status(200).json({
    ok: true,
    trx_id: parsed.trx_id,
    status: 'verified',
    notice: 'Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।'
  });
}
