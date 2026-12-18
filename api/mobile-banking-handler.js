const ALLOWED_MFS_METHODS = new Set(['bkash', 'nagad', 'rocket']);
const ALLOWED_STATUSES = new Set([
    'wait_for_admin_approval',
    'wait_for_user_message',
    'verified',
    'not_matched',
    'duplicate'
]);

function normalizeMfsChannel(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean.includes('bkash')) return 'bkash';
    if (clean.includes('rocket') || clean.includes('nexus')) return 'rocket';
    return 'nagad';
}

function normalizeStatus(raw, fallback = 'wait_for_admin_approval') {
    const clean = String(raw || '').trim().toLowerCase();
    return ALLOWED_STATUSES.has(clean) ? clean : fallback;
}

export async function consumeMobileBankingSmsPayment({
    supabaseServer,
    payload = {},
    expectedAmount = 0,
    companyId = '101',
    compositeUserId = null
}) {
    const cid = String(companyId || payload.company_id || '101').trim() || '101';
    const paymentMethod = normalizeMfsChannel(
        payload.mfs_channel || payload.mobile_banking || payload.payment_method || 'nagad'
    );
    const senderMobile = String(payload.sender_mobile || payload.sender_account || '').trim() || null;
    const receiverAccount = String(payload.receiver_account || '').trim() || null;
    const trxId = String(payload.trx_id || payload.gateway_ref || '').trim().toUpperCase() || null;
    const smsText = String(payload.sms_text || payload.message || '').trim() || null;
    const amount = Number(Number(expectedAmount ?? payload.amount ?? 0).toFixed(2));
    const status = normalizeStatus(payload.status, 'wait_for_admin_approval');

    if (!(amount > 0)) {
        return { verified: false, message: 'Amount অবশ্যই 0-এর বেশি হতে হবে।' };
    }
    if (!trxId && !smsText) {
        return { verified: false, message: 'Transaction ID (TrxID) অথবা SMS Text প্রয়োজন।' };
    }

    const gatewayRef = trxId || `SMS-${Date.now()}`;

    // ১. mobile_banking_sms_logs-এ লগ সংরক্ষণ
    const { data: smsLog, error: smsErr } = await supabaseServer
        .from('mobile_banking_sms_logs')
        .insert([{
            company_id: cid,
            composite_user_id: compositeUserId || null,
            mfs_channel: paymentMethod,
            sender_mobile: senderMobile,
            receiver_account: receiverAccount,
            trx_id: trxId,
            gateway_ref: gatewayRef,
            sms_text: smsText,
            payment_time: payload.payment_time || null,
            payment_date: payload.payment_date || null,
            expected_amount: amount,
            status,
            verified: true
        }])
        .select()
        .single();

    if (smsErr) {
        console.error('[MFS SMS LOG ERROR]:', smsErr);
        return {
            verified: false,
            code: smsErr.code || 'SMS_LOG_ERROR',
            message: `SMS লগ সংরক্ষণ ব্যর্থ (${smsErr.code || 'DB'}): ${smsErr.message}`
        };
    }

    // ২. payment_verifications-এ upsert (duplicate trx_id হলে conflict এড়াতে)
    if (trxId) {
        const { error: verErr } = await supabaseServer
            .from('payment_verifications')
            .upsert([{
                company_id: cid,
                composite_user_id: compositeUserId || null,
                payment_method: paymentMethod,
                trx_id: trxId,
                sender_mobile: senderMobile,
                receiver_account: receiverAccount,
                amount,
                status,
                raw_message: smsText
            }], {
                onConflict: 'trx_id',
                ignoreDuplicates: false
            });

        if (verErr) {
            console.error('[PAYMENT_VERIFICATIONS UPSERT ERROR]:', verErr);
            return {
                verified: false,
                code: verErr.code || 'VERIFICATION_ERROR',
                message: `Payment verification সংরক্ষণ ব্যর্থ (${verErr.code || 'DB'}): ${verErr.message}`
            };
        }
    }

    // ৩. payment_transactions-এ gateway_ref conflict এড়িয়ে insert
    const { error: txErr } = await supabaseServer
        .from('payment_transactions')
        .upsert([{
            company_id: cid,
            composite_user_id: compositeUserId || null,
            gateway_ref: gatewayRef,
            payment_method: paymentMethod,
            amount,
            status
        }], {
            onConflict: 'gateway_ref',
            ignoreDuplicates: true
        });

    if (txErr) {
        console.error('[PAYMENT_TRANSACTIONS UPSERT ERROR]:', txErr);
        return {
            verified: false,
            code: txErr.code || 'TX_ERROR',
            message: `Transaction লগ সংরক্ষণ ব্যর্থ (${txErr.code || 'DB'}): ${txErr.message}`
        };
    }

    return {
        verified: true,
        log_id: smsLog.id,
        trx_id: trxId,
        gateway_ref: gatewayRef,
        payment_method: paymentMethod,
        status,
        message: 'Mobile Banking SMS সাবমিট হয়েছে — Wait for Admin Approval।'
    };
}
