export function normalizeMobileDigits(raw = '') {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length > 10) return digits.slice(3);
    if (digits.startsWith('0') && digits.length === 11) return digits.slice(1);
    return digits;
}

export function parseMobileBankingSms(smsText = '') {
    const text = String(smsText || '').trim();
    if (!text) return { direction: 'unknown', valid: false };

    const receivedMatch = text.match(/received\s+from\s+['"]?([0-9+\-\s]{7,20})/i);
    const paymentToMatch = text.match(/payment\s+to\s+['"]?([0-9+\-\s]{7,20})/i);

    const amountMatch = text.match(/amount\s*[:\-]?\s*(?:tk|bdt)?\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const txnMatch = text.match(/(?:txnid|trxid|txn\s*id|trx\s*id)\s*[:\-]?\s*([A-Z0-9_-]+)/i);
    const balanceMatch = text.match(/balance\s*[:\-]?\s*(?:tk|bdt)?\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const dtMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}:\d{2})/);

    let direction = 'unknown';
    let senderAccount = '';
    let receiverAccount = '';

    if (receivedMatch) {
        direction = 'incoming';
        senderAccount = normalizeMobileDigits(receivedMatch[1]);
    } else if (paymentToMatch) {
        direction = 'outgoing';
        receiverAccount = normalizeMobileDigits(paymentToMatch[1]);
    }

    const amount = amountMatch ? Number(amountMatch[1]) : null;
    const balance = balanceMatch ? Number(balanceMatch[1]) : null;
    const txnId = txnMatch ? txnMatch[1].trim().toUpperCase() : '';
    const dateStr = dtMatch ? dtMatch[1] : '';
    const timeStr = dtMatch ? dtMatch[2] : '';

    return {
        direction,
        sender_account: senderAccount,
        receiver_account: receiverAccount,
        amount: Number.isFinite(amount) ? amount : null,
        txn_id: txnId,
        balance: Number.isFinite(balance) ? balance : null,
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
            Number(outParsed.amount).toFixed(2) === Number(inParsed.amount).toFixed(2),
        datetime_match: Boolean(outParsed.datetime && inParsed.datetime && outParsed.datetime === inParsed.datetime),
        expected_amount_match:
            expectedAmount === null ||
            (inParsed.amount !== null && Number(inParsed.amount).toFixed(2) === Number(expectedAmount).toFixed(2))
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
            balance: inParsed.balance ?? outParsed.balance ?? null,
            datetime: inParsed.datetime || outParsed.datetime || ''
        },
        outgoing: outParsed,
        incoming: inParsed
    };
}
