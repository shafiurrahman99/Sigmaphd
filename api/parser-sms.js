export function normalizeMobile(raw) {
  if (!raw) return "";
  let s = String(raw).trim();

  if (s.includes("*")) {
    return s.replace(/\s+/g, "").toUpperCase();
  }

  s = s.replace(/[^\d+]/g, "");
  if (s.startsWith("+880")) s = "0" + s.slice(4);
  else if (s.startsWith("880")) s = "0" + s.slice(3);
  return s;
}

export function detectChannel(senderId = "", text = "") {
  const combined = `${senderId || ""} ${text || ""}`.toLowerCase();
  if (combined.includes("nagad") || combined.includes("uddokta")) {
    return "nagad";
  }
  if (
    combined.includes("rocket") ||
    combined.includes("nexuspay") ||
    combined.includes("16216") ||
    combined.includes("a/c:")
  ) {
    return "rocket";
  }
  if (combined.includes("bkash") || combined.includes("bka.sh")) {
    return "bkash";
  }
  return "bkash";
}

export function detectRole(text = "", explicitRole = "") {
  const cleanRole = String(explicitRole || "").trim().toLowerCase();
  if (cleanRole === "receiver" || cleanRole === "sender") {
    return cleanRole;
  }

  const lower = String(text || "").toLowerCase();
  const isReceiver =
    /\breceived\b/.test(lower) ||
    /\bcash\s*in\s*received\b/.test(lower) ||
    (/\bcash\s*in\b/.test(lower) && /\bsuccessful\b/.test(lower));

  return isReceiver ? "receiver" : "sender";
}

export function extractDateAndTime(text = "") {
  const dateMatch = text.match(/\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/);
  const timeMatch = text.match(
    /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\s*(AM|PM))?\b/i
  );

  return {
    date: dateMatch ? dateMatch[1].trim() : null,
    time: timeMatch ? timeMatch[0].trim() : null
  };
}

export function parsePaymentSms({
  senderId = "",
  message = "",
  role: explicitRole = "",
  fallbackReceiver = "",
  fallbackSender = ""
} = {}) {
  const clean = String(message || "").replace(/\s+/g, " ").trim();
  if (!clean) {
    return { matched: false, reason: "Empty SMS message" };
  }

  const payment_method = detectChannel(senderId, clean);
  const role = detectRole(clean, explicitRole);

  const amtMatch = clean.match(
    /\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i
  );
  const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, "")) : null;

  const trxMatch = clean.match(
    /\b(?:TxnId|TxnID|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,25})\b/i
  );
  const trx_id = trxMatch ? trxMatch[1].trim().toUpperCase() : null;

  const fromMatch = clean.match(
    /\b(?:from|uddokta)\s*[:\-]?\s*(?:A\/C\s*[:\-]?\s*)?['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i
  );
  const toMatch = clean.match(
    /\bto\s+(?:A\/C\s*[:\-]?\s*)?['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i
  );

  const sender_account =
    normalizeMobile((fromMatch && fromMatch[1]) || fallbackSender || "") || null;

  const receiver_account =
    normalizeMobile((toMatch && toMatch[1]) || fallbackReceiver || "") || null;

  const { date, time } = extractDateAndTime(clean);

  if (!trx_id || !Number.isFinite(amount) || amount === null) {
    return {
      matched: false,
      reason: "Could not extract TrxID or Amount from SMS"
    };
  }

  const dbFields = {
    payment_method,
    trx_id,
    sender_account,
    receiver_account,
    amount,
    sending_date: role === "sender" ? date : null,
    sending_time: role === "sender" ? time : null,
    receiving_date: role === "receiver" ? date : null,
    receiving_time: role === "receiver" ? time : null,
    sender_submitted: role === "sender",
    receiver_submitted: role === "receiver",
    status: role === "sender" ? "wait_for_admin_approval" : "wait_for_user_message"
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

export async function sendSmsToBackend(
  rawMessage,
  extraPayload = {},
  endpoint = "/api/sms"
) {
  const parsed = parsePaymentSms({
    message: rawMessage,
    role: extraPayload.role,
    fallbackReceiver: extraPayload.receiver_account,
    fallbackSender: extraPayload.sender_account
  });

  const payload = {
    role: extraPayload.role || parsed.role || "sender",
    sender: extraPayload.payment_method || parsed.payment_method || "bkash",
    payment_method:
      extraPayload.payment_method || parsed.payment_method || "bkash",
    trx_id: extraPayload.trx_id || parsed.trx_id || undefined,
    sender_account:
      extraPayload.sender_account ?? parsed.sender_account ?? undefined,
    receiver_account:
      extraPayload.receiver_account ?? parsed.receiver_account ?? undefined,
    amount: extraPayload.amount ?? parsed.amount ?? undefined,
    date: extraPayload.date ?? parsed.date ?? undefined,
    time: extraPayload.time ?? parsed.time ?? undefined,
    message: rawMessage,
    dbFields: parsed.matched ? parsed.dbFields : undefined
  };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok && data.ok !== false,
    httpStatus: res.status,
    ...data,
    parsed
  };
}
