const consumedMfsRefs = new Map();
const MFS_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeAmount(val) {
    const num = Number(String(val ?? '').replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) return null;
    return Number(num.toFixed(2));
}

function splitSmsTimestamp(smsText = '') {
    const now = new Date();
    const fallbackDate = now.toISOString().slice(0, 10);
    const fallbackTime = now.toTimeString().slice(0, 8);
    const match = String(smsText || '').match(/(\d{2}\/\d{2}\/\d{2,4}|\d{4}-\d{2}-\d{2})/);
    if (!match) return { sendingDate: fallbackDate, sendingTime: fallbackTime };
    return { sendingDate: fallbackDate, sendingTime: fallbackTime };
}

export async function consumeMobileBankingSmsPayment({
    supabaseServer = null,
    payload = {},
    expectedAmount,
    companyId = '101',
    compositeUserId = null
}) {
    const amount = normalizeAmount(expectedAmount);
    if (amount === null) {
        return { ok: false, verified: false, message: 'সার্ভার-সাইড Net Payable অ্যামাউন্ট সঠিক নয়।' };
    }

    const trxId = String(payload.trx_id || payload.gateway_ref || '').trim().toUpperCase();
    const senderAccount = String(payload.sender_mobile || payload.sender_account || '').trim();
    const channel = String(payload.mfs_channel || 'Mobile Banking').trim();
    const smsText = String(payload.sms_text || '').trim().slice(0, 500);
    const rawContext = String(payload.context_type || 'GENERAL').trim().toUpperCase();
    const contextType = rawContext.startsWith('MFS_') ? rawContext : `MFS_${rawContext}`;
    const cleanCompanyId = String(companyId || '101').trim() || '101';

    if (!trxId || !senderAccount) {
        return { ok: false, verified: false, message: 'Mobile Banking TrxID এবং Sender Mobile প্রয়োজন।' };
    }

    const refKey = `${contextType}:${trxId}`;
    const nowIso = new Date().toISOString();

    if (supabaseServer) {
        try {
            // 1) Replay guard on payment_transactions (exact schema columns only)
            const { data: existingTx, error: selErr } = await supabaseServer
                .from('payment_transactions')
                .select('id, gateway_ref, amount, status, context_type')
                .eq('gateway_ref', trxId)
                .maybeSingle();

            if (!selErr && existingTx) {
                const recordedAmount = normalizeAmount(existingTx.amount);
                if (recordedAmount !== null && Math.abs(recordedAmount - amount) > 0.01) {
                    return {
                        ok: false,
                        verified: false,
                        message: `পেমেন্ট অ্যামাউন্ট মেলেনি (প্রত্যাশিত ৳${amount.toFixed(2)}, রেকর্ডকৃত ৳${recordedAmount.toFixed(2)})।`
                    };
                }
                return {
                    ok: false,
                    verified: false,
                    message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।'
                };
            }

            if (!selErr) {
                const { error: insTxErr } = await supabaseServer
                    .from('payment_transactions')
                    .insert([{
                        gateway_ref: trxId,
                        company_id: cleanCompanyId,
                        composite_user_id: compositeUserId || null,
                        context_type: contextType,
                        amount,
                        status: 'CONSUMED'
                    }]);

                if (insTxErr && String(insTxErr.code || '') === '23505') {
                    return {
                        ok: false,
                        verified: false,
                        message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।'
                    };
                }
            }

            // 2) Audit log on payment_verifications (exact schema columns only)
            const { sendingDate, sendingTime } = splitSmsTimestamp(smsText);
            await supabaseServer
                .from('payment_verifications')
                .insert([{
                    payment_method: `Payment by Mobile Banking (${channel})`,
                    trx_id: trxId,
                    sender_account: senderAccount,
                    receiver_account: smsText || contextType,
                    amount,
                    sending_date: sendingDate,
                    sending_time: sendingTime,
                    sender_submitted: true,
                    receiver_submitted: false,
                    status: 'wait_for_admin_approval',
                    composite_user_id: compositeUserId || null,
                    verified_at: nowIso
                }]);
        } catch (err) {
            console.warn('[MFS SCHEMA LOG WARNING]:', err?.message || err);
        }
    }

    const prev = consumedMfsRefs.get(refKey);
    if (prev && Date.now() - prev.ts < MFS_TTL_MS) {
        return { ok: false, verified: false, message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।' };
    }
    consumedMfsRefs.set(refKey, { ts: Date.now() });

    return {
        ok: true,
        verified: true,
        payment_method: 'Payment by Mobile Banking',
        mfs_channel: channel,
        sender_account: senderAccount,
        gateway_ref: trxId,
        trx_id: trxId,
        amount,
        status: 'wait_for_admin_approval'
    };
}
