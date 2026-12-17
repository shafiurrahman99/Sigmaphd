import crypto from 'crypto';

export const THIRD_PARTY_GATEWAY_SETTINGS = {
    enabled: String(process.env.PAYMENT_GATEWAY_ENABLED || 'false').toLowerCase() === 'true',
    gatewayCode: String(process.env.PAYMENT_GATEWAY_CODE || 'SMS_MANUAL').trim().toUpperCase(),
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
            message: 'Vercel Environment Variables-এ Merchant ID, API Key এবং Verify URL সেট করা নেই।'
        };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(verifyUrl);
        if (parsedUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
            return {
                verified: false,
                reason: 'INSECURE_VERIFY_URL',
                message: 'প্রোডাকশনে Verify URL অবশ্যই HTTPS হতে হবে।'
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
                message: `পেমেন্ট গেটওয়ে থেকে যাচাই করা যায়নি (HTTP ${response.status})।`
            };
        }

        const data = await response.json().catch(() => null);
        if (!data || typeof data !== 'object') {
            return {
                verified: false,
                reason: 'INVALID_GATEWAY_JSON',
                message: 'পেমেন্ট গেটওয়ে থেকে সঠিক রেসপন্স পাওয়া যায়নি।'
            };
        }

        const statusStr = String(
            data.pay_status || data.status || data.payment_status || ''
        ).trim().toUpperCase();

        const isPaidStatus = ['SUCCESSFUL', 'SUCCESS', 'COMPLETED', 'PAID', 'VALID'].includes(statusStr);
        const paidAmount = normalizeAmount(data.amount ?? data.pay_amount ?? data.rec_amount);

        if (!isPaidStatus) {
            return {
                verified: false,
                reason: 'PAYMENT_NOT_COMPLETED',
                message: `পেমেন্ট সম্পন্ন হয়নি (Status: ${statusStr || 'UNKNOWN'})।`
            };
        }

        if (paidAmount === null || Math.abs(paidAmount - amount) > 0.01) {
            return {
                verified: false,
                reason: 'AMOUNT_MISMATCH',
                message: 'পরিশোধিত অ্যামাউন্টের সাথে অর্ডারের অ্যামাউন্ট মিলছে না।'
            };
        }

        return {
            verified: true,
            gatewayResponse: data
        };
    } catch (err) {
        return {
            verified: false,
            reason: 'GATEWAY_NETWORK_ERROR',
            message: err?.name === 'AbortError'
                ? 'পেমেন্ট গেটওয়ে ভেরিফিকেশনে টাইমআউট হয়েছে।'
                : 'পেমেন্ট গেটওয়ের সাথে সংযোগ করা যায়নি।'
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

    // SMS / Manual mode when external gateway is disabled
    if (!THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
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
                message: 'SMS ভেরিফিকেশন রেকর্ড যাচাই করা যায়নি।'
            };
        }

        const list = Array.isArray(smsRows) ? smsRows : [];
        const matchedRow = list.find((r) => {
            const st = String(r.status || '').trim().toLowerCase();
            const isVerified = st === 'verified' || (Boolean(r.sender_submitted) && Boolean(r.receiver_submitted));
            const rowAmt = normalizeAmount(r.amount);
            const amtMatch = rowAmt === null || Math.abs(rowAmt - amount) <= 0.01;
            return isVerified && amtMatch;
        });

        if (!matchedRow) {
            return {
                verified: false,
                reason: 'SMS_NOT_MATCHED_OR_PENDING',
                message: 'এই TrxID-এর SMS এখনো ক্রস-ম্যাচ বা ভেরিফাই হয়নি।'
            };
        }

        const { error: txErr } = await supabaseServer
            .from('payment_transactions')
            .insert([{
                gateway_ref: cleanRef,
                company_id: String(companyId || '101'),
                composite_user_id: compositeUserId || matchedRow.composite_user_id || null,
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

        return {
            verified: true,
            gateway_code: 'SMS_CROSS_VERIFIED',
            merchant_id: matchedRow.receiver_account || 'SMS_RECEIVER',
            payment_method: matchedRow.payment_method
                ? `${String(matchedRow.payment_method).toUpperCase()} (SMS Verified)`
                : 'Mobile Banking (SMS Verified)',
            gateway_ref: cleanRef,
            amount,
            currency: String(currency || 'BDT').toUpperCase(),
            status: 'VERIFIED_AND_CONSUMED'
        };
    }

    // External payment gateway verification when enabled
    const gatewayCheck = await verifyPaymentWithGateway({
        refId: cleanRef,
        amount,
        currency
    });

    if (!gatewayCheck.verified) {
        return {
            verified: false,
            reason: gatewayCheck.reason || 'GATEWAY_VERIFY_FAILED',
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
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode,
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId,
        payment_method: 'Online Payment Gateway',
        gateway_ref: cleanRef,
        amount,
        currency: String(currency || 'BDT').toUpperCase(),
        status: 'VERIFIED_AND_CONSUMED'
    };
}
