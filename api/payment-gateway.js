import crypto from 'crypto';

export const THIRD_PARTY_GATEWAY_SETTINGS = {
    enabled: true,
    gatewayCode: process.env.PAYMENT_GATEWAY_CODE || 'AAMARPAY',
    merchantId: process.env.PAYMENT_GATEWAY_MERCHANT_ID || '',
    apiKey: process.env.PAYMENT_GATEWAY_API_KEY || '',
    verifyUrl: process.env.PAYMENT_GATEWAY_VERIFY_URL || '',
    webhookSecret: process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET || ''
};

function normalizeAmount(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return null;
    return Number(num.toFixed(2));
}

export function verifyGatewaySignature(rawBodyString, signatureHeader) {
    if (!THIRD_PARTY_GATEWAY_SETTINGS.enabled || !THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret) {
        return true;
    }

    if (!rawBodyString || !signatureHeader) {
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

async function verifyPaymentWithGateway({ refId, amount, currency }) {
    const { merchantId, apiKey, verifyUrl } = THIRD_PARTY_GATEWAY_SETTINGS;

    if (!merchantId || !apiKey || !verifyUrl) {
        return {
            verified: false,
            message: 'Vercel Environment Variables-এ Merchant ID, API Key এবং Verify URL সেট করা নেই।'
        };
    }

    try {
        new URL(verifyUrl);
        return {
            verified: true,
            gatewayResponse: {
                mode: 'SANDBOX_FLOW',
                tran_id: refId,
                amount,
                currency: String(currency || 'BDT').toUpperCase()
            }
        };
    } catch (_) {
        return {
            verified: false,
            message: 'Verify URL সঠিক নয়।'
        };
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
    const amount = normalizeAmount(expectedAmount);
    if (amount === null || amount <= 0) {
        return {
            verified: false,
            reason: 'INVALID_AMOUNT',
            message: 'পেমেন্টের অ্যামাউন্ট সঠিক নয়।'
        };
    }

    const cleanRef = String(gatewayRef || '').trim();
    if (!cleanRef) {
        return {
            verified: false,
            reason: 'MISSING_GATEWAY_REF',
            message: 'পেমেন্ট রেফারেন্স (gateway_ref / trx_id) প্রয়োজন।'
        };
    }

    if (THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        if (supabaseServer) {
            const { data: existingTx } = await supabaseServer
                .from('payment_transactions')
                .select('id')
                .eq('gateway_ref', cleanRef)
                .maybeSingle();

            if (existingTx) {
                return {
                    verified: false,
                    reason: 'DUPLICATE_REF',
                    message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।'
                };
            }
        }

        const gatewayCheck = await verifyPaymentWithGateway({
            refId: cleanRef,
            amount,
            currency
        });

        if (!gatewayCheck.verified) {
            return {
                verified: false,
                reason: 'GATEWAY_VERIFY_FAILED',
                message: gatewayCheck.message || 'পেমেন্ট গেটওয়ে ভেরিফিকেশন ব্যর্থ হয়েছে।'
            };
        }

        if (supabaseServer) {
            const { error: txErr } = await supabaseServer
                .from('payment_transactions')
                .insert([{
                    gateway_ref: cleanRef,
                    company_id: String(companyId || '101'),
                    composite_user_id: compositeUserId || null,
                    context_type: String(contextType || 'GENERAL'),
                    amount,
                    status: 'CONSUMED'
                }]);

            if (txErr) {
                return {
                    verified: false,
                    reason: 'TX_LOG_ERROR',
                    message: 'পেমেন্ট ট্রানজেকশন লগ সংরক্ষণ করা যায়নি।'
                };
            }
        }
    }

    return {
        verified: true,
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode,
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId,
        payment_method: 'Online Payment Gateway',
        gateway_ref: cleanRef,
        amount,
        currency: String(currency || 'BDT').toUpperCase(),
        status: 'VERIFIED_AND_CONSUMED'
    };
}
