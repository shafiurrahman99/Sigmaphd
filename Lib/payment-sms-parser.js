const MONTHS = {
  JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
  JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12'
};

export function normalizeMobile(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim();
  const maskedMatch = cleaned.match(/(\*+\d{2,6})/);
  if (maskedMatch) return maskedMatch[1];

  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('880') && digits.length >= 13) {
    return digits.slice(2, 13);
  }
  return digits.length === 12 ? digits.slice(0, 11) : digits;
}

function formatTime24(rawTime) {
  const t = String(rawTime).trim();
  const ampmMatch = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i);
  if (ampmMatch) {
    let hours = parseInt(ampmMatch[1], 10);
    const minutes = ampmMatch[2];
    const seconds = ampmMatch[3] || '00';
    const meridiem = ampmMatch[4].toUpperCase();
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;
    return `${String(hours).padStart(2, '0')}:${minutes}:${seconds}`;
  }
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(t)) {
    const [h, m, s] = t.split(':');
    return `${h.padStart(2, '0')}:${m}:${s}`;
  }
  if (/^\d{1,2}:\d{2}$/.test(t)) {
    const [h, m] = t.split(':');
    return `${h.padStart(2, '0')}:${m}:00`;
  }
  return null;
}

function parseDateTime(text) {
  // 1) Rocket style: 08-DEC-26 04:34:48 pm
  const alphaMatch = text.match(
    /\b(\d{1,2})[\-\/]([A-Za-z]{3})[\-\/](\d{2,4})[\s,at:-]+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\b/i
  );
  if (alphaMatch) {
    const day = alphaMatch[1].padStart(2, '0');
    const month = MONTHS[alphaMatch[2].toUpperCase()] || '01';
    const year = alphaMatch[3].length === 2 ? `20${alphaMatch[3]}` : alphaMatch[3];
    return {
      date: `${year}-${month}-${day}`,
      time: formatTime24(alphaMatch[4])
    };
  }

  // 2) Numeric style: 19/09/2025 11:23 or 03/12/2026 10:56
  const numMatch = text.match(
    /\b(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})[\s,at:-]+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\b/i
  );
  if (numMatch) {
    const [d, m, yRaw] = numMatch[1].split(/[\/\-]/);
    const year = yRaw.length === 2 ? `20${yRaw}` : yRaw;
    return {
      date: `${year}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
      time: formatTime24(numMatch[2])
    };
  }

  const now = new Date();
  return {
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 8)
  };
}

export function detectMethod(senderId = '', message = '') {
  const s = String(senderId).trim();
  const m = String(message);

  if (s === '16216' || /\brocket\b/i.test(s) || /\brocket\b/i.test(m) || /\bnexuspay\b/i.test(m) || /\bA\/C:/i.test(m)) {
    return 'rocket';
  }
  if (/\bbkash\b/i.test(s) || /\bbkash\b/i.test(m) || /you have received tk/i.test(m)) {
    return 'bkash';
  }
  if (/\bnagad\b/i.test(s) || /\bNAGAD\b/.test(m) || /\bnagad\b/i.test(m) || /\bcash\s*in\s*received\b/i.test(m) || /\bpayment\s*to\b/i.test(m)) {
    return 'nagad';
  }
  return null;
}

export function parsePaymentSms({ senderId = '', message = '', fallbackReceiver = '' }) {
  const cleanText = String(message).replace(/\s+/g, ' ').trim();
  const paymentMethod = detectMethod(senderId, cleanText);

  if (!paymentMethod) {
    return { matched: false, reason: 'Unrecognized payment SMS.' };
  }

  const isOutgoing = /\b(sent\s+to|paid\s+to|payment\s+to|send\s+money\s+to)\b/i.test(cleanText);
  const role = isOutgoing ? 'sender' : 'receiver';

  // First Tk/BDT match is transaction amount (avoids Fee / Balance)
  const amountMatch = cleanText.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);

  // TrxID / TxnId / TxnID
  const trxMatch = cleanText.match(/\b(?:TxnId|TxnID|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,25})\b/i);

  // Sender number in received SMS: "from 01685008594", "from A/C:***650", or "Uddokta: 01760624779"
  const fromMatch = cleanText.match(
    /\b(?:from|Uddokta|Agent)\s*[:\-]?\s*(?:A\/C\s*[:\-]?\s*)?['"]?([*0-9+\-\s]{3,18})['"]?/i
  );

  // Receiver number in sent SMS: "to '01818589423'" or "to A/C:01818589423"
  const toMatch = cleanText.match(
    /\bto\s+(?:A\/C\s*[:\-]?\s*)?['"]?([*0-9+\-\s]{3,18})['"]?/i
  );

  const amount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : null;
  const trxId = trxMatch ? trxMatch[1].trim().toUpperCase() : null;
  const senderAccount = fromMatch ? normalizeMobile(fromMatch[1]) : null;
  const receiverAccount = toMatch ? normalizeMobile(toMatch[1]) : normalizeMobile(fallbackReceiver);
  const { date, time } = parseDateTime(cleanText);

  if (!trxId || !amount || Number.isNaN(amount) || amount <= 0) {
    return { matched: false, payment_method: paymentMethod, reason: 'Missing TrxID or Amount.' };
  }

  return {
    matched: true,
    role,
    payment_method: paymentMethod,
    trx_id: trxId,
    sender_account: senderAccount,
    receiver_account: receiverAccount,
    amount,
    date,
    time
  };
}
