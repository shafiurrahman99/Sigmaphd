import crypto from 'crypto';

function normalizePhoneDigits(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length > 10) {
        return digits.slice(3);
    }
    if (digits.startsWith('0') && digits.length === 11) {
        return digits.slice(1);
    }
    return digits;
}

function roundMoney(val) {
    const num = Number(val);
    return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

export function parseMobileBankingSms(smsText = '') {
    const text = String(smsText || '').trim();
    if (!text) return { direction: 'unknown', valid: false };

    const receivedMatch = text.match(/received\s+from\s+['"]?([0-9+\-\s]{7,20})/i);
    const paymentToMatch = text.match(/payment\s+to\s+['"]?([0-9+\-\s]{7,20})/i);

    const amountMatch = text.match(/amount\s*[:\-]?\s*(?:tk|bdt)?\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const txnMatch = text.match(/(?:txnid|trxid|txn\s*id|trx\s*id)\s*[:\-]?\s*([A-Z0-9_-]+)/i);
    const dtMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}:\d{2})/);

    let direction = 'unknown';
    let senderAccount = '';
    let receiverAccount = '';

    if (receivedMatch) {
        direction = 'incoming';
        senderAccount = normalizePhoneDigits(receivedMatch[1]);
    } else if (paymentToMatch) {
        direction = 'outgoing';
        receiverAccount = normalizePhoneDigits(paymentToMatch[1]);
    }

    const amount = amountMatch ? Number(amountMatch[1]) : null;
    const txnId = txnMatch ? txnMatch[1].trim().toUpperCase() : '';
    const dateStr = dtMatch ? dtMatch[1] : '';
    const timeStr = dtMatch ? dtMatch[2] : '';

    return {
        direction,
        sender_account: senderAccount,
        receiver_account: receiverAccount,
        amount: Number.isFinite(amount) ? roundMoney(amount) : null,
        txn_id: txnId,
        date: dateStr,
        time: timeStr,
        datetime: dateStr && timeStr ? `${dateStr} ${timeStr}` : '',
        valid: Boolean(direction !== 'unknown' && amount && txnId)
    };
}

export function crossCheckSmsPair(senderSmsText = '', receiverSmsText = '', expectedAmount = null) {
    const outParsed = parseMobileBankingSms(senderSmsText);
    const inParsed = parseMobileBankingSms(receiverSmsText);

    const checks = {
        direction_ok: outParsed.direction === 'outgoing' && inParsed.direction === 'incoming',
        txn_match: Boolean(outParsed.txn_id && inParsed.txn_id && outParsed.txn_id === inParsed.txn_id),
        amount_match:
            outParsed.amount !== null &&
            inParsed.amount !== null &&
            roundMoney(outParsed.amount) === roundMoney(inParsed.amount),
        datetime_match: Boolean(outParsed.datetime && inParsed.datetime && outParsed.datetime === inParsed.datetime),
        expected_amount_match:
            expectedAmount === null ||
            (inParsed.amount !== null && roundMoney(inParsed.amount) === roundMoney(expectedAmount))
    };

    const score = Object.values(checks).filter(Boolean).length;
    const status =
        checks.direction_ok && checks.txn_match && checks.amount_match && checks.expected_amount_match
            ? 'CROSS_MATCHED'
            : 'MISMATCH_OR_INCOMPLETE';

    return {
        status,
        score,
        checks,
        merged_fields: {
            sender_account: inParsed.sender_account || outParsed.sender_account || '',
            receiver_account: outParsed.receiver_account || inParsed.receiver_account || '',
            amount: inParsed.amount ?? outParsed.amount ?? null,
            txn_id: inParsed.txn_id || outParsed.txn_id || '',
            datetime: inParsed.datetime || outParsed.datetime || ''
        },
        outgoing: outParsed,
        incoming: inParsed
    };
}

function normalizeTxnId(payload = {}) {
    const raw =
        payload.txn_id ||
        payload.trx_id ||
        payload.gateway_ref ||
        payload.sms_ref ||
        '';
    const clean = String(raw).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (clean) return clean;

    const fallbackSeed = `${payload.sender_account || ''}:${payload.receiver_account || ''}:${payload.amount || ''}:${payload.sms_datetime_raw || ''}`;
    if (!fallbackSeed.replace(/:/g, '').trim()) return '';
    return `SMS_${crypto.createHash('sha256').update(fallbackSeed).digest('hex').slice(0, 12).toUpperCase()}`;
}

export async function consumeMobileBankingSmsPayment({
    supabaseServer,
    payload = {},
    expectedAmount = 0,
    companyId = '101',
    compositeUserId = null
}) {
    const outgoingSms = String(payload.outgoing_sms || '').trim();
    const incomingSms = String(payload.incoming_sms || '').trim();
    const expected = roundMoney(expectedAmount);

    const crossCheck = crossCheckSmsPair(outgoingSms, incomingSms, expected > 0 ? expected : null);
    const merged = crossCheck.merged_fields;

    const txnId = normalizeTxnId({
        ...payload,
        txn_id: merged.txn_id || payload.txn_id || payload.trx_id
    });

    if (!txnId) {
        return {
            verified: false,
            message: 'সঠিক TxnID / TrxID অথবা SMS তথ্য প্রয়োজন।'
        };
    }

    const detectedAmount = roundMoney(merged.amount ?? payload.amount ?? expected);
    if (!(detectedAmount > 0)) {
        return {
            verified: false,
            message: 'সঠিক ট্রান্সফার Amount পাওয়া যায়নি।'
        };
    }

    const senderAccount = normalizePhoneDigits(merged.sender_account || payload.sender_account || payload.sender_mobile || '');
    const receiverAccount = normalizePhoneDigits(merged.receiver_account || payload.receiver_account || '');
    const sourceTrusted = Boolean(payload._verified_receiver_webhook === true);
    const status = sourceTrusted && crossCheck.status === 'CROSS_MATCHED'
        ? 'CONSUMED'
        : 'WAIT_FOR_ADMIN_APPROVAL';

    if (supabaseServer) {
        const { data: existing, error: fetchErr } = await supabaseServer
            .from('payment_consumptions')
            .select('id, consumed_at, status, composite_user_id, company_id')
            .eq('gateway_ref', txnId)
            .maybeSingle();

        if (!fetchErr && existing) {
            if (existing.consumed_at || String(existing.status || '').toUpperCase() === 'CONSUMED') {
                return {
                    verified: false,
                    message: 'এই TxnID / পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
                };
            }
        }

        const { error: upsertErr } = await supabaseServer
            .from('payment_consumptions')
            .upsert([{
                company_id: String(companyId || '101'),
                composite_user_id: compositeUserId || null,
                context_type: String(payload.context_type || 'MOBILE_BANKING_SMS').toUpperCase(),
                gateway_ref: txnId,
                expected_amount: expected > 0 ? expected : detectedAmount,
                verified_amount: detectedAmount,
                cross_check_status: crossCheck.status,
                status,
                consumed_at: status === 'CONSUMED' ? new Date().toISOString() : null
            }], { onConflict: 'gateway_ref' });

        if (upsertErr) {
            if (upsertErr.code === '23505') {
                return {
                    verified: false,
                    message: 'এই TxnID ইতিমধ্যে রেজিস্টার্ড বা ব্যবহৃত হয়েছে।'
                };
            }
            console.warn('[MFS PAYMENT CONSUMPTION WARNING]:', upsertErr.message || upsertErr);
        }
    }

    return {
        verified: true,
        gateway_ref: txnId,
        trx_id: txnId,
        sender_account: senderAccount || null,
        receiver_account: receiverAccount || null,
        amount: detectedAmount,
        sms_datetime_raw: merged.datetime || payload.sms_datetime_raw || null,
        cross_check_status: crossCheck.status,
        cross_check_score: crossCheck.score,
        source_trusted: sourceTrusted,
        status: status === 'CONSUMED' ? 'verified' : 'wait_for_admin_approval'
    };
}
