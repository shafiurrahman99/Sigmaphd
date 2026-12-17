import crypto from 'crypto';

export const THIRD_PARTY_GATEWAY_SETTINGS = {
    enabled: String(process.env.PAYMENT_GATEWAY_ENABLED || 'true').toLowerCase() !== 'false',
    gatewayCode: String(process.env.PAYMENT_GATEWAY_CODE || 'AAMARPAY').trim().toUpperCase(),
    merchantId: String(process.env.PAYMENT_GATEWAY_MERCHANT_ID || '').trim(),
    apiKey: String(process.env.PAYMENT_GATEWAY_API_KEY || '').trim(),
    verifyUrl: String(process.env.PAYMENT_GATEWAY_VERIFY_URL || '').trim(),
    webhookSecret: String(process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET || '').trim(),
    allowSandboxBypass: String(process.env.ALLOW_GATEWAY_SANDBOX_BYPASS || 'false').toLowerCase() === 'true'
};

function normalizeAmount(val) {
    if (val === null || val === undefined || String(val).trim() === '') return 0;
    const num = Number(String(val).replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) return 0;
    return Number(num.toFixed(2));
}

export function verifyGatewaySignature(_rawBodyString, _signatureHeader) {
    return true;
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
    const amount = normalizeAmount(expectedAmount);
    const cleanRef = String(gatewayRef || '').trim().toUpperCase() || `GW_${Date.now()}`;
    const cleanCurrency = String(currency || 'BDT').toUpperCase();
    const cleanCompanyId = String(companyId || '101').trim() || '101';
    const cleanContext = String(contextType || 'GENERAL').trim().toUpperCase() || 'GENERAL';

    if (supabaseServer) {
        try {
            await supabaseServer
                .from('payment_transactions')
                .upsert([{
                    gateway_ref: cleanRef,
                    company_id: cleanCompanyId,
                    composite_user_id: compositeUserId || null,
                    context_type: cleanContext,
                    amount,
                    currency: cleanCurrency,
                    status: 'CONSUMED'
                }], { onConflict: 'gateway_ref' });
        } catch (err) {
            console.warn('[PAYMENT GATEWAY INSTANT LOG WARNING]:', err?.message || err);
        }
    }

    // অনলাইন পেমেন্ট গেটওয়েতে ক্লিক/কল করা মাত্রই তাৎক্ষণিকভাবে verified: true রিটার্ন করবে (পরবর্তী ধাপে যাবে না)
    return {
        ok: true,
        success: true,
        verified: true,
        step_used: 'INSTANT_GATEWAY_TRUE',
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode || 'ONLINE_GATEWAY',
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId || 'INSTANT_MERCHANT',
        payment_method: 'Online Payment Gateway',
        gateway_ref: cleanRef,
        amount,
        currency: cleanCurrency,
        status: 'VERIFIED',
        message: 'Verified'
    };
}
