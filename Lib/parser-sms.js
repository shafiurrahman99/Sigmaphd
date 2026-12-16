export function normalizeMobile(raw) {
  if (!raw) return '';
  let s = String(raw).trim();

  // মাস্কড নাম্বার যেমন ***650 বা ***1234 থাকলে ঠিক রাখবে
  if (s.includes('*')) {
    return s.replace(/\s+/g, '').toUpperCase();
  }

  s = s.replace(/[^\d+]/g, '');
  if (s.startsWith('+880')) s = '0' + s.slice(4);
  else if (s.startsWith('880')) s = '0' + s.slice(3);
  return s;
}

function detectChannel(senderId = '', text = '') {
  const combined = `${senderId || ''} ${text || ''}`.toLowerCase();
  if (combined.includes('nagad') || combined.includes('uddokta')) return 'nagad';
  if (
    combined.includes('rocket') ||
    combined.includes('nexuspay') ||
    combined.includes('16216') ||
    combined.includes('a/c:')
  ) {
    return 'rocket';
  }
  if (combined.includes('bkash') || combined.includes('bka.sh')) return 'bkash';
  return 'bkash';
}

function extractDateAndTime(text = '') {
  const dateMatch = text.match(/\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/);
  const timeMatch = text.match(
    /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\s*(AM|PM))?\b/i
  );

  return {
    date: dateMatch ? dateMatch[1].trim() : null,
    time: timeMatch ? timeMatch[0].trim() : null
  };
}

function detectRole(text = '', explicitRole = '') {
  const cleanRole = String(explicitRole || '').trim().toLowerCase();
  if (cleanRole === 'receiver' || cleanRole === 'sender') {
    return cleanRole;
  }

  const lower = String(text || '').toLowerCase();
  const isReceiver =
    /\breceived\b/.test(lower) ||
    /\bcash\s*in\s*received\b/.test(lower) ||
    (/\bcash\s*in\b/.test(lower) && /\bsuccessful\b/.test(lower));

  return isReceiver ? 'receiver' : 'sender';
}

/**
 * SMS থেকে মূল তথ্য বের করে
 * @param {Object} input
 * @param {string} [input.senderId]
 * @param {string} input.message
 * @param {string} [input.role]
 * @param {string} [input.fallbackReceiver]
 * @param {string} [input.fallbackSender]
 */
export function parsePaymentSms({
  senderId = '',
  message = '',
  role: explicitRole = '',
  fallbackReceiver = '',
  fallbackSender = ''
} = {}) {
  const clean = String(message || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return { matched: false, reason: 'Empty SMS message' };
  }

  const payment_method = detectChannel(senderId, clean);
  const role = detectRole(clean, explicitRole);

  // ১. Amount (যেমন Tk 110.00 বা Tk 5,100.00 বা BDT 500)
  const amtMatch = clean.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null;

  // ২. TrxID / TxnID
  const trxMatch = clean.match(/\b(?:TxnId|TxnID|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,25})\b/i);
  const trx_id = trxMatch ? trxMatch[1].trim().toUpperCase() : null;

  // ৩. From / Uddokta ও To নাম্বার
  const fromMatch = clean.match(
    /\b(?:from|uddokta)\s*[:\-]?\s*(?:A\/C\s*[:\-]?\s*)?['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i
  );
  const toMatch = clean.match(
    /\bto\s+(?:A\/C\s*[:\-]?\s*)?['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i
  );

  const sender_account =
    normalizeMobile((fromMatch && fromMatch[1]) || fallbackSender || '') || null;

  const receiver_account =
    normalizeMobile((toMatch && toMatch[1]) || fallbackReceiver || '') || null;

  // ৪. Date ও Time
  const { date, time } = extractDateAndTime(clean);

  if (!trx_id || !Number.isFinite(amount) || amount === null) {
    return {
      matched: false,
      reason: 'Could not extract TrxID or Amount from SMS'
    };
  }

  // ১৫ কলামের payment_verifications টেবিল অনুযায়ী ম্যাপ করা ফিল্ড
  const dbFields = {
    payment_method,
    trx_id,
    sender_account,
    receiver_account,
    amount,
    sending_date: role === 'sender' ? date : null,
    sending_time: role === 'sender' ? time : null,
    receiving_date: role === 'receiver' ? date : null,
    receiving_time: role === 'receiver' ? time : null,
    sender_submitted: role === 'sender',
    receiver_submitted: role === 'receiver',
    status: role === 'sender' ? 'wait_for_admin_approval' : 'wait_for_user_message'
  };

  return {
    matched: true,
    role,
    payment_method,
    trx_id,
    sender_account,
    receiver_account,
    amount,
    date,
    time,
    dbFields
  };
}

/**
 * ব্রাউজার ফর্ম/ইনপুট এলিমেন্টগুলোতে পার্স করা ডেটা অটো-ফিলাপ করার হেল্পার
 * @param {string} rawMessage
 * @param {Object} elements - ব্রাউজারের DOM ইনপুট/স্প্যান রেফারেন্স
 */
export function fillFormFromSms(rawMessage, elements = {}) {
  const parsed = parsePaymentSms({ message: rawMessage });

  if (!parsed.matched) {
    return parsed;
  }

  const setVal = (el, val) => {
    if (!el) return;
    if ('value' in el) el.value = val ?? '';
    else el.textContent = val ?? '';
  };

  setVal(elements.channelEl, parsed.payment_method);
  setVal(elements.roleEl, parsed.role);
  setVal(elements.amountEl, parsed.amount);
  setVal(elements.trxIdEl, parsed.trx_id);
  setVal(
    elements.accountEl,
    parsed.role === 'receiver'
      ? parsed.sender_account || parsed.receiver_account || ''
      : parsed.receiver_account || parsed.sender_account || ''
  );
  setVal(elements.dateEl, parsed.date || '');
  setVal(elements.timeEl, parsed.time || '');

  return parsed;
}

/**
 * ব্রাউজার থেকে সরাসরি /api/submit-payment-sms ব্যাকএন্ডে পাঠানোর হেল্পার
 */
export async function submitParsedSmsToDatabase(rawMessage, extraPayload = {}, endpoint = '/api/submit-payment-sms') {
  const parsed = parsePaymentSms({
    message: rawMessage,
    role: extraPayload.role,
    fallbackReceiver: extraPayload.receiver_account,
    fallbackSender: extraPayload.sender_account
  });

  if (!parsed.matched) {
    return {
      ok: false,
      error: parsed.reason || 'SMS parse failed',
      parsed
    };
  }

  const body = {
    role: extraPayload.role || parsed.role,
    sender: extraPayload.payment_method || parsed.payment_method,
    payment_method: extraPayload.payment_method || parsed.payment_method,
    trx_id: extraPayload.trx_id || parsed.trx_id,
    sender_account: extraPayload.sender_account ?? parsed.sender_account,
    receiver_account: extraPayload.receiver_account ?? parsed.receiver_account,
    amount: extraPayload.amount ?? parsed.amount,
    date: extraPayload.date ?? parsed.date,
    time: extraPayload.time ?? parsed.time,
    message: rawMessage,
    dbFields: parsed.dbFields
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok && data.ok !== false,
    httpStatus: res.status,
    ...data,
    parsed
  };
}
