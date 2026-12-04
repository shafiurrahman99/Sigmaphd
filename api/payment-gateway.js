import crypto from 'crypto';

// =========================================================================
// [THIRD-PARTY PAYMENT GATEWAY API SETTINGS — এখানে বসাবেন]
// ভবিষ্যতে থার্ড-পার্টি পেমেন্ট গেটওয়ে ব্যবহার করলে শুধু এখানে:
// - পেমেন্ট গেটওয়ের কোড নাম্বার / Merchant ID / Store ID
// - API Key / Secret Key / Verify URL / Webhook Secret
// বসিয়ে `enabled: true` করবেন। আপাতত এটি `enabled: false` থাকায় সাকসেস দেখাবে।
// =========================================================================
export const THIRD_PARTY_GATEWAY_SETTINGS = {
    enabled: false, // থার্ড-পার্টি গেটওয়ে লাইভ করলে true করবেন
    gatewayCode: process.env.PAYMENT_GATEWAY_CODE || 'TEMP_GATEWAY_SUCCESS', // এখানে পেমেন্ট গেটওয়ের কোড নাম্বার বসাবেন
    merchantId: process.env.PAYMENT_GATEWAY_MERCHANT_ID || '', // এখানে মার্চেন্ট/স্টোর কোড নাম্বার বসাবেন
    apiKey: process.env.PAYMENT_GATEWAY_API_KEY || '', // এখানে API Key / Secret বসাবেন
    verifyUrl: process.env.PAYMENT_GATEWAY_VERIFY_URL || '', // এখানে গেটওয়ের Verify API URL বসাবেন
    webhookSecret: process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET || '' // এখানে Webhook Secret বসাবেন
};

function normalizeAmount(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return null;
    return Number(num.toFixed(2));
}

export function verifyGatewaySignature(rawBodyString, signatureHeader) {
    // থার্ড-পার্টি গেটওয়ে অ্যাক্টিভ না থাকলে আপাতত পাস করবে
    if (!THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        return true;
    }

    if (!THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret || !rawBodyString || !signatureHeader) {
        return false;
    }

    try {
        const expectedHex = crypto
            .createHmac('sha256', THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret)
            .update(rawBodyString)
            .digest('hex');

        const providedClean = String(signatureHeader).replace(/^sha256=/i, '').trim();
        const sigBuf = Buffer.from(providedClean, 'utf8');
        const expBuf = Buffer.from(expectedHex, 'utf8');

        if (sigBuf.length !== expBuf.length) return false;
        return crypto.timingSafeEqual(sigBuf, expBuf);
    } catch (_) {
        return false;
    }
}

export async function verifyAndConsumeGatewayPayment({
    supabaseServer = null,
    gatewayRef,
    expectedAmount,
    currency = 'BDT',
    companyId = '101',
    compositeUserId = null,
    contextType = 'GENERAL'
}) {
    const amount = normalizeAmount(expectedAmount) ?? 0;
    const refId = String(gatewayRef || '').trim() || `GW-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

    // =====================================================================
    // [THIRD-PARTY GATEWAY VERIFY BLOCK — এখানে গেটওয়ের API কল ও কোড বসাবেন]
    // যখন THIRD_PARTY_GATEWAY_SETTINGS.enabled = true করবেন, তখন এখানে:
    // 1. refId ও amount দিয়ে থার্ড-পার্টি পেমেন্ট গেটওয়ে ভেরিফিকেশন করবেন।
    // 2. ৮-কলামের `payment_transactions` টেবিলে লগ সংরক্ষণ করবেন
    //    (id, gateway_ref, company_id, composite_user_id, context_type,
    //     amount, status, এবং আলাদা created_at কলাম)।
    // =====================================================================
    if (THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        // এখানে ভবিষ্যতে থার্ড-পার্টি পেমেন্ট গেটওয়ের প্রকৃত API ভেরিফিকেশন যুক্ত করবেন

        if (supabaseServer) {
            const { error: txErr } = await supabaseServer
                .from('payment_transactions')
                .insert([{
                    gateway_ref: refId,
                    company_id: String(companyId || '101'),
                    composite_user_id: compositeUserId || null,
                    context_type: String(contextType || 'GENERAL'),
                    amount,
                    status: 'CONSUMED'
                }]);

            if (txErr) {
                return {
                    verified: false,
                    reason: 'DUPLICATE_OR_TX_LOG_ERROR',
                    message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে বা লগ করা যায়নি।'
                };
            }
        }
    }

    // আপাতত গেটওয়ে অ্যাক্টিভ না থাকায় (enabled: false) সরাসরি সাকসেস রিটার্ন করা হচ্ছে
    return {
        verified: true,
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode,
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId || 'CONFIG_PENDING',
        payment_method: 'Online Payment Gateway',
        gateway_ref: refId,
        amount,
        currency: String(currency || 'BDT').toUpperCase(),
        status: 'READY_AND_ACCEPTED'
    };
}

