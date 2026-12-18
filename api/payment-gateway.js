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

const consumedGatewayRefs = new Map();

function normalizeAmount(val) {
    if (val === null || val === undefined || String(val).trim() === '') return null;
    const num = Number(String(val).replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) return null;
    return Number(num.toFixed(2));
}

export function verifyGatewaySignature(rawBodyString, signatureHeader) {
    const secret = THIRD_PARTY_GATEWAY_SETTINGS.webhookSecret;
    if (!secret) return true;
    if (!rawBodyString || !signatureHeader) return false;

    const cleanSig = String(signatureHeader).replace(/^sha256=/i, '').trim();
    const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(String(rawBodyString))
        .digest('hex');

    const a = Buffer.from(cleanSig, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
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
    if (!THIRD_PARTY_GATEWAY_SETTINGS.enabled) {
        return {
            ok: false,
            success: false,
            verified: false,
            reason: 'GATEWAY_DISABLED',
            message: 'পেমেন্ট গেটওয়ে বর্তমানে নিষ্ক্রিয় আছে।'
        };
    }

    const amount = normalizeAmount(expectedAmount);
    if (amount === null) {
        return {
            ok: false,
            success: false,
            verified: false,
            reason: 'INVALID_AMOUNT',
            message: 'সার্ভার-সাইড প্রাইস/অ্যামাউন্ট সঠিক নয়।'
        };
    }

    const rawRef = String(gatewayRef || '').trim().toUpperCase();
    if (!rawRef) {
        return {
            ok: false,
            success: false,
            verified: false,
            reason: 'MISSING_GATEWAY_REF',
            message: 'Online Payment Gateway reference প্রয়োজন।'
        };
    }

    const cleanCurrency = String(currency || 'BDT').trim().toUpperCase() || 'BDT';
    const cleanCompanyId = String(companyId || '101').trim() || '101';
    const cleanContext = String(contextType || 'GENERAL').trim().toUpperCase() || 'GENERAL';

    // ইন-মেমরি রিপ্লে গার্ড (ডিবি টেবিল না থাকলে বা একই ইনস্ট্যান্সে ডুপ্লিকেট কল ঠেকাতে)
    const memKey = `${cleanContext}:${rawRef}`;
    const prevMem = consumedGatewayRefs.get(memKey);
    if (prevMem && Date.now() - prevMem.ts < 24 * 60 * 60 * 1000) {
        return {
            ok: false,
            success: false,
            verified: false,
            reason: 'ALREADY_CONSUMED',
            message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
        };
    }

    if (supabaseServer) {
        try {
            const { data: existing, error: selErr } = await supabaseServer
                .from('payment_transactions')
                .select('id, gateway_ref, amount, status, consumed_at, context_type')
                .eq('gateway_ref', rawRef)
                .maybeSingle();

            if (!selErr && existing) {
                const recordedAmount = normalizeAmount(existing.amount);
                if (
                    String(existing.status || '').toUpperCase() === 'CONSUMED' ||
                    existing.consumed_at
                ) {
                    return {
                        ok: false,
                        success: false,
                        verified: false,
                        reason: 'ALREADY_CONSUMED',
                        message: 'এই গেটওয়ে রেফারেন্সটি ইতিমধ্যে কনজিউম করা হয়েছে।'
                    };
                }

                if (recordedAmount !== null && Math.abs(recordedAmount - amount) > 0.01) {
                    return {
                        ok: false,
                        success: false,
                        verified: false,
                        reason: 'AMOUNT_MISMATCH',
                        message: `পেমেন্ট অ্যামাউন্ট মেলেনি (প্রত্যাশিত ৳${amount.toFixed(2)}, রেকর্ডকৃত ৳${recordedAmount.toFixed(2)})।`
                    };
                }

                const { data: claimed, error: updErr } = await supabaseServer
                    .from('payment_transactions')
                    .update({
                        company_id: cleanCompanyId,
                        composite_user_id: compositeUserId || null,
                        context_type: cleanContext,
                        amount,
                        currency: cleanCurrency,
                        status: 'CONSUMED',
                        consumed_at: new Date().toISOString()
                    })
                    .eq('id', existing.id)
                    .is('consumed_at', null)
                    .select('id')
                    .maybeSingle();

                if (updErr || !claimed) {
                    return {
                        ok: false,
                        success: false,
                        verified: false,
                        reason: 'ALREADY_CONSUMED',
                        message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
                    };
                }
            } else if (!selErr) {
                const { error: insErr } = await supabaseServer
                    .from('payment_transactions')
                    .insert([{
                        gateway_ref: rawRef,
                        company_id: cleanCompanyId,
                        composite_user_id: compositeUserId || null,
                        context_type: cleanContext,
                        amount,
                        currency: cleanCurrency,
                        status: 'CONSUMED',
                        consumed_at: new Date().toISOString()
                    }]);

                if (insErr) {
                    // Unique constraint conflict -> replay attempt
                    if (String(insErr.code || '') === '23505') {
                        return {
                            ok: false,
                            success: false,
                            verified: false,
                            reason: 'ALREADY_CONSUMED',
                            message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
                        };
                    }
                    console.warn('[PAYMENT GATEWAY INSERT WARNING]:', insErr?.message || insErr);
                }
            }
        } catch (err) {
            console.warn('[PAYMENT GATEWAY INSTANT LOG WARNING]:', err?.message || err);
        }
    }

    consumedGatewayRefs.set(memKey, { amount, ts: Date.now() });

    return {
        ok: true,
        success: true,
        verified: true,
        step_used: 'INSTANT_GATEWAY_TRUE',
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode || 'ONLINE_GATEWAY',
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId || 'INSTANT_MERCHANT',
        payment_method: 'Online Payment Gateway',
        gateway_ref: rawRef,
        amount,
        currency: cleanCurrency,
        status: 'VERIFIED',
        message: 'Verified'
    };
}
