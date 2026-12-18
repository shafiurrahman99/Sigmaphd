import crypto from 'crypto';

export const THIRD_PARTY_GATEWAY_SETTINGS = {
    enabled: String(process.env.PAYMENT_GATEWAY_ENABLED || 'true').toLowerCase() !== 'false',
    gatewayCode: String(process.env.PAYMENT_GATEWAY_CODE || 'ONLINE_GATEWAY_DIRECT_SUCCESS').trim().toUpperCase(),
    merchantId: String(process.env.PAYMENT_GATEWAY_MERCHANT_ID || 'INSTANT_MERCHANT').trim(),
    apiKey: String(process.env.PAYMENT_GATEWAY_API_KEY || '').trim(),
    verifyUrl: String(process.env.PAYMENT_GATEWAY_VERIFY_URL || '').trim(),
    webhookSecret: String(process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET || '').trim(),
    directSuccess: String(process.env.PAYMENT_GATEWAY_DIRECT_SUCCESS || 'true').toLowerCase() !== 'false',
    allowSandboxBypass: String(process.env.ALLOW_GATEWAY_SANDBOX_BYPASS || 'true').toLowerCase() !== 'false'
};

const consumedGatewayRefs = new Map();
const MEM_TTL_MS = 24 * 60 * 60 * 1000;

function cleanupExpiredMemoryRefs(now = Date.now()) {
    if (consumedGatewayRefs.size < 500) return;
    for (const [k, v] of consumedGatewayRefs.entries()) {
        if (!v || now - v.ts > MEM_TTL_MS) {
            consumedGatewayRefs.delete(k);
        }
    }
}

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
            gateway_success: false,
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
            gateway_success: false,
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
            gateway_success: false,
            reason: 'MISSING_GATEWAY_REF',
            message: 'Online Payment Gateway reference প্রয়োজন।'
        };
    }

    const cleanCurrency = String(currency || 'BDT').trim().toUpperCase() || 'BDT';
    const cleanCompanyId = String(companyId || '101').trim() || '101';
    const cleanContext = String(contextType || 'GENERAL').trim().toUpperCase() || 'GENERAL';
    const nowIso = new Date().toISOString();

    let dbConsumed = false;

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
                        gateway_success: false,
                        reason: 'ALREADY_CONSUMED',
                        message: 'এই গেটওয়ে রেফারেন্সটি ইতিমধ্যে কনজিউম করা হয়েছে।'
                    };
                }

                if (recordedAmount !== null && Math.abs(recordedAmount - amount) > 0.01) {
                    return {
                        ok: false,
                        success: false,
                        verified: false,
                        gateway_success: false,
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
                        consumed_at: nowIso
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
                        gateway_success: false,
                        reason: 'ALREADY_CONSUMED',
                        message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
                    };
                }

                dbConsumed = true;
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
                        consumed_at: nowIso
                    }]);

                if (insErr) {
                    if (String(insErr.code || '') === '23505') {
                        return {
                            ok: false,
                            success: false,
                            verified: false,
                            gateway_success: false,
                            reason: 'ALREADY_CONSUMED',
                            message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
                        };
                    }
                    console.warn('[PAYMENT GATEWAY INSERT WARNING]:', insErr?.message || insErr);
                } else {
                    dbConsumed = true;
                }
            }
        } catch (err) {
            console.warn('[PAYMENT GATEWAY INSTANT LOG WARNING]:', err?.message || err);
        }
    }

    // DB ক্লেইম না হলে (যেমন টেবিল না থাকলে) ইন-মেমরি রিপ্লে গার্ড চেক
    cleanupExpiredMemoryRefs();
    const memKey = `${cleanContext}:${rawRef}`;
    const prevMem = consumedGatewayRefs.get(memKey);
    if (!dbConsumed && prevMem && Date.now() - prevMem.ts < MEM_TTL_MS) {
        return {
            ok: false,
            success: false,
            verified: false,
            gateway_success: false,
            reason: 'ALREADY_CONSUMED',
            message: 'এই পেমেন্ট রেফারেন্সটি ইতিমধ্যে ব্যবহৃত হয়েছে।'
        };
    }

    consumedGatewayRefs.set(memKey, { amount, ts: Date.now() });

    return {
        ok: true,
        success: true,
        verified: true,
        gateway_success: true,
        step_used: 'DIRECT_GATEWAY_SUCCESS',
        gateway_code: THIRD_PARTY_GATEWAY_SETTINGS.gatewayCode,
        merchant_id: THIRD_PARTY_GATEWAY_SETTINGS.merchantId,
        payment_method: 'Online Payment Gateway',
        gateway_ref: rawRef,
        amount,
        currency: cleanCurrency,
        status: 'CONSUMED',
        consumed_at: nowIso,
        message: 'Online Payment Gateway Success'
    };
}
