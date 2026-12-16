function normalizeMobile(raw) {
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

function detectChannel(senderId = "", text = "") {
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

function detectRole(text = "", explicitRole = "") {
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

function extractDateAndTime(text = "") {
  const dateMatch = text.match(/\b(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/);
  const timeMatch = text.match(
    /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\s*(AM|PM))?\b/i
  );

  return {
    date: dateMatch ? dateMatch[1].trim() : null,
    time: timeMatch ? timeMatch[0].trim() : null
  };
}

function toPgDate(rawDate) {
  if (!rawDate) return null;
  const s = String(rawDate).trim();
  if (!s) return null;

  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return s;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, "0");
    const month = dmyMatch[2].padStart(2, "0");
    let year = dmyMatch[3];
    if (year.length === 2) {
      year = Number(year) >= 70 ? `19${year}` : `20${year}`;
    }
    return `${year}-${month}-${day}`;
  }

  // YYYY/MM/DD
  const ymdSlashMatch = s.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/);
  if (ymdSlashMatch) {
    const year = ymdSlashMatch[1];
    const month = ymdSlashMatch[2].padStart(2, "0");
    const day = ymdSlashMatch[3].padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  return s;
}

function parsePaymentSms({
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

  return {
    matched: true,
    role,
    payment_method,
    trx_id,
    sender_account,
    receiver_account,
    amount,
    date,
    time
  };
}

function getSupabaseHeaders(serviceKey) {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
    Prefer: "return=representation"
  };
}

function parseJsonBody(rawBody) {
  if (!rawBody) return {};
  if (typeof rawBody === "string") {
    try {
      return JSON.parse(rawBody);
    } catch (_) {
      return {};
    }
  }
  if (typeof rawBody === "object") {
    return rawBody;
  }
  return {};
}

async function sbSelect(baseUrl, serviceKey, queryString) {
  const url = `${baseUrl}/rest/v1/payment_verifications?${queryString}`;
  const res = await fetch(url, {
    method: "GET",
    headers: getSupabaseHeaders(serviceKey)
  });

  const data = await res.json().catch(() => []);
  if (!res.ok) {
    throw new Error(
      data?.message || data?.error || `Supabase SELECT failed with status ${res.status}`
    );
  }
  return Array.isArray(data) ? data : [];
}

async function sbInsert(baseUrl, serviceKey, rowObj) {
  const url = `${baseUrl}/rest/v1/payment_verifications`;
  const res = await fetch(url, {
    method: "POST",
    headers: getSupabaseHeaders(serviceKey),
    body: JSON.stringify(rowObj)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data?.message || data?.error || `Supabase INSERT failed with status ${res.status}`
    );
  }
  return Array.isArray(data) ? data[0] : data;
}

async function sbUpdate(baseUrl, serviceKey, id, patchObj) {
  const url = `${baseUrl}/rest/v1/payment_verifications?id=eq.${encodeURIComponent(id)}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: getSupabaseHeaders(serviceKey),
    body: JSON.stringify(patchObj)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data?.message || data?.error || `Supabase UPDATE failed with status ${res.status}`
    );
  }
  return Array.isArray(data) ? data[0] : data;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({
      ok: false,
      error: "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not configured"
    });
  }

  try {
    const body = parseJsonBody(req.body);

    const parsed = parsePaymentSms({
      senderId: body.sender || body.senderId || body.payment_method || body.from || "",
      message: body.message || body.sms || body.text || "",
      role: body.role || "",
      fallbackReceiver: body.receiverAccount || body.receiver_account || "",
      fallbackSender: body.senderAccount || body.sender_account || ""
    });

    const role =
      body.role === "receiver" || body.role === "sender"
        ? body.role
        : parsed.matched
          ? parsed.role
          : "sender";

    const payment_method = String(
      body.payment_method ||
        body.sender ||
        (parsed.matched ? parsed.payment_method : "bkash")
    )
      .trim()
      .toLowerCase();

    const trx_id = String(
      body.trx_id ||
        body.trxId ||
        body.dbFields?.trx_id ||
        (parsed.matched ? parsed.trx_id : "")
    )
      .trim()
      .toUpperCase();

    const rawAmount =
      body.amount !== undefined && body.amount !== null && body.amount !== ""
        ? body.amount
        : parsed.matched
          ? parsed.amount
          : null;

    const amount =
      rawAmount !== null && rawAmount !== undefined && String(rawAmount).trim() !== ""
        ? Number(String(rawAmount).replace(/,/g, ""))
        : NaN;

    if (!trx_id || !Number.isFinite(amount)) {
      return res.status(400).json({
        ok: false,
        error: parsed.reason || "Valid trx_id and amount are required"
      });
    }

    const sender_account =
      normalizeMobile(
        body.senderAccount ||
          body.sender_account ||
          body.dbFields?.sender_account ||
          (parsed.matched ? parsed.sender_account : "")
      ) || null;

    const receiver_account =
      normalizeMobile(
        body.receiverAccount ||
          body.receiver_account ||
          body.dbFields?.receiver_account ||
          (parsed.matched ? parsed.receiver_account : "")
      ) || null;

    const rawDate =
      body.date ||
      (role === "receiver" ? body.receiving_date : body.sending_date) ||
      (parsed.matched ? parsed.date : null) ||
      null;

    const date = toPgDate(rawDate);

    const time =
      body.time ||
      (role === "receiver" ? body.receiving_time : body.sending_time) ||
      (parsed.matched ? parsed.time : null) ||
      null;

    const isSender = role === "sender";
    const initialStatus = isSender ? "wait_for_admin_approval" : "wait_for_user_message";

    const existingRows = await sbSelect(
      supabaseUrl,
      serviceKey,
      `payment_method=eq.${encodeURIComponent(payment_method)}&trx_id=eq.${encodeURIComponent(trx_id)}&select=*&limit=1`
    );

    if (existingRows.length === 0) {
      const inserted = await sbInsert(supabaseUrl, serviceKey, {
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
        status: initialStatus
      });

      return res.status(200).json({
        ok: true,
        trx_id,
        status: initialStatus,
        notice: isSender ? "Wait for Admin Approval" : "Wait for Your Transaction Message",
        id: inserted?.id ?? null
      });
    }

    const row = existingRows[0];
    const nextSenderSubmitted = Boolean(row.sender_submitted) || isSender;
    const nextReceiverSubmitted = Boolean(row.receiver_submitted) || !isSender;

    const nextStatus =
      row.status === "verified"
        ? "verified"
        : nextSenderSubmitted && nextReceiverSubmitted
          ? "verified"
          : initialStatus;

    const updated = await sbUpdate(supabaseUrl, serviceKey, row.id, {
      sender_account: sender_account ?? row.sender_account,
      receiver_account: receiver_account ?? row.receiver_account,
      sending_date: isSender ? date ?? row.sending_date : row.sending_date,
      sending_time: isSender ? time ?? row.sending_time : row.sending_time,
      receiving_date: !isSender ? date ?? row.receiving_date : row.receiving_date,
      receiving_time: !isSender ? time ?? row.receiving_time : row.receiving_time,
      sender_submitted: nextSenderSubmitted,
      receiver_submitted: nextReceiverSubmitted,
      status: nextStatus,
      verified_at:
        nextStatus === "verified"
          ? row.verified_at || new Date().toISOString()
          : row.verified_at
    });

    return res.status(200).json({
      ok: true,
      trx_id,
      status: nextStatus,
      notice:
        nextStatus === "verified"
          ? "Verified — পেমেন্ট সফলভাবে যাচাই হয়েছে।"
          : isSender
            ? "Wait for Admin Approval"
            : "Wait for Your Transaction Message",
      id: updated?.id ?? row.id
    });
  } catch (err) {
    console.error("API_SMS_ERROR:", err);
    return res.status(500).json({
      ok: false,
      error: "Database operation failed",
      detail: err?.message || null
    });
  }
}
