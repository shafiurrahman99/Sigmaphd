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
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Number(num.toFixed(2));
}

export function verifyGatewaySignature(rawBodyString, signatureHeader) {
    if (!THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        return true;
    }

    if (!THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret) {
        console.error('[GATEWAY SECURITY ERROR]: PAYMENT_GATEWAY_WEBHOOK_SECRET is missing.');
        return false;
    }

    if (!rawBodyString || !signatureHeader) {
        return false;
    }

    try {
        const expectedHex = crypto
            .createHmac('sha256', THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret)
            .update(String(rawBodyString))
            .digest('hex');

        const providedClean = String(signatureHeader).replace(/^sha256=/i, '').trim().toLowerCase();
        const sigBuf = Buffer.from(providedClean, 'utf8');
        const expBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');

        if (sigBuf.length === 0 || sigBuf.length !== expBuf.length) return false;
        return crypto.timingSafeEqual(sigBuf, expBuf);
    } catch (_) {
        return false;
    }
}

async function verifyPaymentWithGateway({ refId, amount, currency }) {
    const { merchantId, apiKey, verifyUrl, allowSandboxBypass } = THIRD_PARTY_GATEWAY_SETTINGS;

    if (!merchantId || !apiKey || !verifyUrl) {
        return {
            verified: false,
            reason: 'MISSING_GATEWAY_ENV',
            message: 'গেটওয়ে কনফিগারেশন পাওয়া যায়নি।'
        };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(verifyUrl);
        if (parsedUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
            return {
                verified: false,
                reason: 'INSECURE_VERIFY_URL',
                message: 'Verify URL অবশ্যই HTTPS হতে হবে।'
            };
        }
    } catch (_) {
        return {
            verified: false,
            reason: 'INVALID_VERIFY_URL',
            message: 'Verify URL সঠিক নয়।'
        };
    }

    if (allowSandboxBypass && process.env.NODE_ENV !== 'production') {
        return {
            verified: true,
            gatewayResponse: {
                mode: 'SANDBOX_BYPASS',
                tran_id: refId,
                amount,
                currency: String(currency || 'BDT').toUpperCase()
            }
        };
    }

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        const endpoint = new URL(parsedUrl.toString());
        endpoint.searchParams.set('store_id', merchantId);
        endpoint.searchParams.set('signature_key', apiKey);
        endpoint.searchParams.set('request_id', refId);
        endpoint.searchParams.set('tran_id', refId);
        endpoint.searchParams.set('type', 'json');

        const response = await fetch(endpoint.toString(), {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            signal: controller.signal
        }).finally(() => clearTimeout(timeout));

        if (!response.ok) {
            return {
                verified: false,
                reason: 'GATEWAY_HTTP_ERROR',
                message: `গেটওয়ে যাচাই ব্যর্থ (HTTP ${response.status})।`
            };
        }

        const data = await response.json().catch(() => null);
        if (!data || typeof data !== 'object') {
            return {
                verified: false,
                reason: 'INVALID_GATEWAY_JSON',
                message: 'গেটওয়ে থেকে সঠিক রেসপন্স পাওয়া যায়নি।'
            };
        }

        const statusStr = String(
            data.pay_status || data.status || data.payment_status || ''
        ).trim().toUpperCase();

        const isPaidStatus = ['SUCCESSFUL', 'SUCCESS', 'COMPLETED', 'PAID', 'VALID'].includes(statusStr);
        const paidAmount = normalizeAmount(data.amount ?? data.pay_amount ?? data.rec_amount);

        if (!isPaidStatus || paidAmount === null || Math.abs(paidAmount - amount) > 0.01) {
            return {
                verified: false,
                reason: 'GATEWAY_NOT_VERIFIED',
                message: 'গেটওয়ে পেমেন্ট যাচাই হয়নি।'
            };
        }

        return {
            verified: true,
            gatewayResponse: data
        };
    } catch (err) {
        return {
            verified: false,
            reason: err?.name === 'AbortError' ? 'GATEWAY_TIMEOUT' : 'GATEWAY_NETWORK_ERROR',
            message: 'গেটওয়ের সাথে সংযোগ করা যায়নি।'
        };
    }
}

async function verifySecondStepSmsCrossCheck({
    supabaseServer,
    cleanRef,
    amount,
    currency,
    companyId,
    compositeUserId,
    contextType
}) {
    if (!supabaseServer) {
        return {
            verified: false,
            reason: 'MISSING_DB_CLIENT',
            message: 'ডেটাবেস কানেকশন পাওয়া যায়নি।'
        };
    }

    const { data: smsRows, error: smsErr } = await supabaseServer
        .from('payment_verifications')
        .select('*')
        .eq('trx_id', cleanRef)
        .order('id', { ascending: false })
        .limit(5);

    if (smsErr) {
        return {
            verified: false,
            reason: 'SMS_LOOKUP_ERROR',
            message: 'SMS ক্রস-চেক রেকর্ড যাচাই করা যায়নি।'
        };
    }

    const list = Array.isArray(smsRows) ? smsRows : [];
    const matchedVerifiedRow = list.find((r) => {
        const st = String(r.status || '').trim().toLowerCase();
        const isCrossVerified =
            st === 'verified' || (Boolean(r.sender_submitted) && Boolean(r.receiver_submitted));
        const rowAmt = normalizeAmount(r.amount);
        const amtOk = rowAmt === null || Math.abs(rowAmt - amount) <= 0.01;
        return isCrossVerified && amtOk;
    });

    if (!matchedVerifiedRow) {
        return {
            verified: false,
            reason: 'SMS_CROSS_CHECK_NOT_VERIFIED',
            message: 'প্রথম ধাপ (গেটওয়ে) ব্যর্থ হয়েছে এবং দ্বিতীয় ধাপে (SMS ক্রস-চেক) ভেরিফাইড রেকর্ড পাওয়া যায়নি।'
        };
    }

    const { error: txErr } = await supabaseServer
        .from('payment_transactions')
        .insert([{
            gateway_ref: cleanRef,
            company_id: String(companyId || '101'),
            composite_user_id: compositeUserId || matchedVerifiedRow.composite_user_id || null,
            context_type: String(contextType || 'NEW_LICENSE'),
            amount,
            currency: String(currency || 'BDT').toUpperCase(),
            status: 'CONSUMED'
        }]);

    if (txErr) {
        if (String(txErr.code) === '23505') {
            return {
                verified: false,
                reason: 'DUPLICATE_REF',
                message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।'
            };
        }
        return {
            verified: false,
            reason: 'TX_LOG_ERROR',
            message: 'পেমেন্ট ট্রানজেকশন লগ সংরক্ষণ করা যায়নি।'
        };
    }

    return {
        verified: true,
        step_used: 'SECOND_STEP_SMS_CROSS_CHECK',
        gateway_code: 'SMS_CROSS_VERIFIED',
        merchant_id: matchedVerifiedRow.receiver_account || 'SMS_RECEIVER',
        payment_method: matchedVerifiedRow.payment_method
            ? `${String(matchedVerifiedRow.payment_method).toUpperCase()} (SMS Cross-Checked)`
            : 'Mobile Banking (SMS Cross-Checked)',
        gateway_ref: cleanRef,
        amount,
        currency: String(currency || 'BDT').toUpperCase(),
        status: 'VERIFIED_AND_CONSUMED'
    };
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
    if (amount === null) {
        return {
            verified: false,
            reason: 'INVALID_AMOUNT',
            message: 'পেমেন্টের অ্যামাউন্ট সঠিক নয়।'
        };
    }

    const cleanRef = String(gatewayRef || '').trim().toUpperCase();
    if (!cleanRef || cleanRef.length > 120) {
        return {
            verified: false,
            reason: 'MISSING_OR_INVALID_GATEWAY_REF',
            message: 'সঠিক পেমেন্ট রেফারেন্স (gateway_ref / trx_id) প্রয়োজন।'
        };
    }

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

    // ১ম ধাপ: অনলাইন গেটওয়ে চেক (সাকসেস হলে সরাসরি রেজিস্টার নিউ লাইসেন্সে যাবে)
    if (THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        const gatewayCheck = await verifyPaymentWithGateway({
            refId: cleanRef,
            amount,
            currency
        });

        if (gatewayCheck.verified) {
            if (supabaseServer) {
                const { error: txErr } = await supabaseServer
                    .from('payment_transactions')
                    .insert([{
                        gateway_ref: cleanRef,
                        company_id: String(companyId || '101'),
                        composite_user_id: compositeUserId || null,
                        context_type: String(contextType || 'GENERAL'),
                        amount,
                        currency: String(currency || 'BDT').toUpperCase(),
                        status: 'CONSUMED'
                    }]);

                if (txErr) {
                    if (String(txErr.code) === '23505') {
                        return {
                            verified: false,
                            reason: 'DUPLICATE_REF',
                            message: 'এই পেমেন্ট রেফারেন্সটি ইতোমধ্যে ব্যবহৃত হয়েছে।'
                        };
                    }
                    return {
                        verified: false,
                        reason: 'TX_LOG_ERROR',
                        message: 'পেমেন্ট ট্রানজেকশন লগ সংরক্ষণ করা যায়নি।'
                    };
                }
            }

            return {
                verified: true,
                step_used: 'FIRST_STEP_GATEWAY',
                gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode,
                merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId,
                payment_method: 'Online Payment Gateway',
                gateway_ref: cleanRef,
                amount,
                currency: String(currency || 'BDT').toUpperCase(),
                status: 'VERIFIED_AND_CONSUMED'
            };
        }
    }

    // ২য় ধাপ: প্রথম ধাপ ব্যর্থ হলে SMS ক্রস-চেক করে ভেরিফাইড হলে সামনে এগোবে
    return verifySecondStepSmsCrossCheck({
        supabaseServer,
        cleanRef,
        amount,
        currency,
        companyId,
        compositeUserId,
        contextType
    });
}
