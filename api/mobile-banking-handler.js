const consumedMfsRefs = new Map();
const MFS_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeAmount(val) {
    const num = Number(String(val ?? '').replace(/,/g, '').trim());
    if (!Number.isFinite(num) || num <= 0) return null;
    return Number(num.toFixed(2));
}

function splitSmsTimestamp(smsText = '') {
    const now = new Date();
    const fallbackDate = now.toISOString().slice(0, 10);
    const fallbackTime = now.toTimeString().slice(0, 8);
    const raw = String(smsText || '');

    const isoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (isoMatch) {
        return { sendingDate: isoMatch[1], sendingTime: fallbackTime };
    }

    const dmyMatch = raw.match(/\b(\d{2})\/(\d{2})\/(\d{2,4})\b/);
    if (dmyMatch) {
        const day = dmyMatch[1];
        const month = dmyMatch[2];
        const year = dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3];
        return { sendingDate: `${year}-${month}-${day}`, sendingTime: fallbackTime };
    }

    return { sendingDate: fallbackDate, sendingTime: fallbackTime };
}

function cleanupMemoryCache() {
    const now = Date.now();
    for (const [key, entry] of consumedMfsRefs.entries()) {
        if (!entry || now - entry.ts >= MFS_TTL_MS) {
            consumedMfsRefs.delete(key);
        }
    }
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

    cleanupMemoryCache();
    const refKey = `${contextType}:${trxId}`;
    const cached = consumedMfsRefs.get(refKey);
    if (cached && Date.now() - cached.ts < MFS_TTL_MS) {
        return { ok: false, verified: false, message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।' };
    }

    const nowIso = new Date().toISOString();

    if (supabaseServer) {
        const { data: existingTx, error: selErr } = await supabaseServer
            .from('payment_transactions')
            .select('id, gateway_ref, amount, status, context_type')
            .eq('gateway_ref', trxId)
            .maybeSingle();

        if (selErr) {
            return { ok: false, verified: false, message: 'পেমেন্ট রেকর্ড যাচাই করা যায়নি।' };
        }

        if (existingTx) {
            const recordedAmount = normalizeAmount(existingTx.amount);
            if (recordedAmount !== null && Math.abs(recordedAmount - amount) > 0.01) {
                return {
                    ok: false,
                    verified: false,
                    message: `পেমেন্ট অ্যামাউন্ট মেলেনি (প্রত্যাশিত ৳${amount.toFixed(2)}, রেকর্ডকৃত ৳${recordedAmount.toFixed(2)})।`
                };
            }
            return { ok: false, verified: false, message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।' };
        }

        const { error: insTxErr } = await supabaseServer
            .from('payment_transactions')
            .insert([{
                gateway_ref: trxId,
                company_id: cleanCompanyId,
                composite_user_id: compositeUserId || null,
                context_type: contextType,
                amount,
                status: 'PENDING_APPROVAL'
            }]);

        if (insTxErr) {
            if (String(insTxErr.code || '') === '23505') {
                return { ok: false, verified: false, message: 'এই Mobile Banking TrxID ইতিমধ্যে ব্যবহৃত হয়েছে।' };
            }
            return { ok: false, verified: false, message: 'পেমেন্ট লেনদেন সংরক্ষণ করা যায়নি।' };
        }

        const { sendingDate, sendingTime } = splitSmsTimestamp(smsText);
        const { error: insVerErr } = await supabaseServer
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

        if (insVerErr) {
            await supabaseServer
                .from('payment_transactions')
                .delete()
                .eq('gateway_ref', trxId)
                .eq('status', 'PENDING_APPROVAL');

            return { ok: false, verified: false, message: 'SMS ভেরিফিকেশন লগ সংরক্ষণ করা যায়নি।' };
        }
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
