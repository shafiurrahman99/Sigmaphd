/**
 * =========================================================================
 * Sigma PhD™ - CLIENT SCRIPT (UI, Rendering, Modals & API Connector)
 * ========================================================================= */

const BRIDGE_CHANNEL = 'SIGMAPHD_DASHBOARD_BRIDGE';
const PROXY_URL = '/api/root-proxy';
const TRUSTED_ORIGIN = window.location.origin;

const SIGMA_MOBILE_BANKING_CONFIG = {
    mode: 'MOBILE_BANKING_SMS',
    label: 'Payment by Mobile Banking'
};

let GLOBAL_COMPANY_ID = "101";
let currentUserName = "";
let currentUserId = "";
let currentCompositeUserId = "";
let currentFixedCouponCode = "";
let currentWalletBalance = 0;
let emailOtpChallengeToken = "";
let pendingEmailChangeTarget = "";
let activePricingConfig = {
    vatPct: 0,
    calcMode: 'AFTER_WALLET',
    validityRules: [],
    lotRules: [],
    singleRule: null
};

let validityExpiryTime = 0;
let validityCountdownTimer = null;
let isValidityExpiredSession = false;
let isAwaitingValidityApproval = false;
let activeDevices = 1;

let accountsMasterRecords = [];
let incomeExpenseRecords = [];
let loanGivenRecords = [];
let loanTakenRecords = [];
let marketExpenses = [];
let serverMonthlySummary = [];
let memoCart = [];
let currentMemoNumber = "";
let validityCart = [];
let latestLotSummary = null;
let latestValiditySummary = null;
let latestSingleSummary = null;
let latestVerifiedSmsPayment = null;

let activePrivatePartner = null;
let universalMessages = [];
let privateMessagesMap = {};

const expandedSummaryYears = {};
const MONTH_SHORT_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* =========================================================================
 * SAFE CLIENT FALLBACKS (IF EXTERNAL HELPERS ARE NOT LOADED YET)
 * ========================================================================= */
function safeEscapeHtml(str = '') {
    if (typeof escapeHtml === 'function') return escapeHtml(str);
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeSanitizeText(val = '', maxLen = 200) {
    if (typeof sanitizeTextInput === 'function') return sanitizeTextInput(val, maxLen);
    return String(val ?? '').trim().slice(0, maxLen);
}

function safeFormatMoney(val = 0) {
    if (typeof formatMoney === 'function') return formatMoney(val);
    return `৳ ${roundClientMoney(val).toFixed(2)}`;
}

function safeShowToast(msg, type = 'info') {
    if (typeof showToast === 'function') return showToast(msg, type);
    console.warn(`[${type}]`, msg);
}

function safeOpenModal(id) {
    if (typeof openModal === 'function') return openModal(id);
    document.getElementById(id)?.classList.remove('hidden');
}

function safeCloseModal(id) {
    if (typeof closeModal === 'function') return closeModal(id);
    document.getElementById(id)?.classList.add('hidden');
}

function safeGetSessionToken(actionName = '') {
    if (typeof getSessionToken === 'function') return getSessionToken(actionName);
    return '';
}

function createClientIdempotencyKey(prefix = 'sms') {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}_${crypto.randomUUID()}`;
    }
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function mapContextToOrderType(contextType = '') {
    const k = String(contextType || '').toLowerCase();
    if (k.includes('lot')) return { order_type: 'lot', request_type: 'Lot' };
    if (k.includes('validity')) return { order_type: 'validity', request_type: 'Validity' };
    return { order_type: 'single', request_type: 'Single' };
}

/* =========================================================================
 * PRICING NORMALIZATION & CALCULATION HELPERS (AFTER_WALLET VAT)
 * ========================================================================= */
function roundClientMoney(val) {
    const num = Number(val);
    return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

function normalizePricingSummary(raw = {}, fallbackWallet = currentWalletBalance, fallbackVatPct = activePricingConfig?.vatPct || 0) {
    const s = raw || {};
    const walletBalance = roundClientMoney(s.walletBalance ?? fallbackWallet ?? 0);
    const baseTotal = Math.max(0, roundClientMoney(s.baseTotal ?? s.subtotal ?? 0));
    const discountPct = Math.min(100, Math.max(0, roundClientMoney(s.discountPct ?? 0)));
    const discountTotal = Math.max(0, roundClientMoney(s.discountTotal ?? (baseTotal * discountPct) / 100));
    const subtotal = Math.max(0, roundClientMoney(s.subtotal ?? (baseTotal - discountTotal)));
    const walletDeducted = Math.max(0, roundClientMoney(s.walletDeducted ?? 0));
    const afterWalletAmount = Math.max(0, roundClientMoney(s.afterWalletAmount ?? (subtotal - walletDeducted)));
    const vatPct = Math.min(100, Math.max(0, roundClientMoney(s.vatPct ?? fallbackVatPct ?? 0)));
    const vatAmount = Math.max(0, roundClientMoney(s.vatAmount ?? (afterWalletAmount * vatPct) / 100));
    const payableAmount = Math.max(0, roundClientMoney(s.payableAmount ?? (afterWalletAmount + vatAmount)));

    return {
        ...s,
        quantity: Number(s.quantity ?? 1) || 1,
        unitPrice: roundClientMoney(s.unitPrice ?? 0),
        totalDays: Number(s.totalDays ?? 0) || 0,
        walletBalance,
        baseTotal,
        discountPct,
        discountTotal,
        subtotal,
        walletDeducted,
        afterWalletAmount,
        vatPct,
        vatAmount,
        payableAmount,
        calcMode: 'AFTER_WALLET'
    };
}

function computeFallbackLotSummary(qty = 10, useWallet = false) {
    const cleanQty = Math.max(1, parseInt(qty, 10) || 1);
    const slabs = [...(activePricingConfig?.lotRules || [])]
        .sort((a, b) => Number(b.target_value ?? 0) - Number(a.target_value ?? 0));
    const matched = slabs.find((r) => cleanQty >= Number(r.target_value ?? 0)) || null;
    const unitPrice = roundClientMoney(matched?.base_amount > 0 ? matched.base_amount : 100);
    const discountPct = Math.min(100, Math.max(0, roundClientMoney(matched?.rate_pct ?? 0)));
    const baseTotal = roundClientMoney(cleanQty * unitPrice);
    const discountTotal = roundClientMoney((baseTotal * discountPct) / 100);
    const subtotal = Math.max(0, roundClientMoney(baseTotal - discountTotal));
    const walletDeducted = useWallet ? roundClientMoney(Math.min(Math.max(0, currentWalletBalance), subtotal)) : 0;
    const afterWalletAmount = Math.max(0, roundClientMoney(subtotal - walletDeducted));
    const vatPct = Math.min(100, Math.max(0, roundClientMoney(activePricingConfig?.vatPct ?? 0)));
    const vatAmount = roundClientMoney((afterWalletAmount * vatPct) / 100);
    const payableAmount = roundClientMoney(afterWalletAmount + vatAmount);

    return normalizePricingSummary({
        quantity: cleanQty,
        unitPrice,
        discountPct,
        baseTotal,
        discountTotal,
        subtotal,
        walletDeducted,
        afterWalletAmount,
        vatPct,
        vatAmount,
        payableAmount
    });
}

/* =========================================================================
 * CLIENT SMS AUTO-PARSER & CROSS-CHECKER (NO BALANCE)
 * ========================================================================= */
function normalizeClientPhoneDigits(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (digits.startsWith('880') && digits.length > 10) return digits.slice(3);
    if (digits.startsWith('0') && digits.length === 11) return digits.slice(1);
    return digits;
}

function parseClientMobileBankingSms(smsText = '') {
    const text = String(smsText || '').trim();
    if (!text) return { direction: 'unknown', valid: false };

    const receivedMatch = text.match(/received\s+from\s+['"]?([0-9+\-\s]{7,20})/i);
    const paymentToMatch = text.match(/payment\s+to\s+['"]?([0-9+\-\s]{7,20})/i);
    const amountMatch = text.match(/amount\s*[:\-]?\s*(?:tk|bdt)?\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const txnMatch = text.match(/(?:txnid|trxid|txn\s*id|trx\s*id)\s*[:\-]?\s*([A-Z0-9_-]+)/i);
    const dtMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})\s+(\d{1,2}:\d{2})/);

    let direction = 'unknown';
    let senderAccount = '';
    let receiverAccount = '';

    if (receivedMatch) {
        direction = 'incoming';
        senderAccount = normalizeClientPhoneDigits(receivedMatch[1]);
    } else if (paymentToMatch) {
        direction = 'outgoing';
        receiverAccount = normalizeClientPhoneDigits(paymentToMatch[1]);
    }

    const amount = amountMatch ? roundClientMoney(Number(amountMatch[1])) : null;
    const txnId = txnMatch ? txnMatch[1].trim().toUpperCase() : '';
    const dateStr = dtMatch ? dtMatch[1] : '';
    const timeStr = dtMatch ? dtMatch[2] : '';

    return {
        direction,
        sender_account: senderAccount,
        receiver_account: receiverAccount,
        amount,
        txn_id: txnId,
        datetime: dateStr && timeStr ? `${dateStr} ${timeStr}` : '',
        valid: Boolean(direction !== 'unknown' && amount && txnId)
    };
}

function crossCheckClientSmsPair(outgoingSms = '', incomingSms = '', expectedAmount = null) {
    const outParsed = parseClientMobileBankingSms(outgoingSms);
    const inParsed = parseClientMobileBankingSms(incomingSms);

    const checks = {
        direction_ok: outParsed.direction === 'outgoing' && inParsed.direction === 'incoming',
        txn_match: Boolean(outParsed.txn_id && inParsed.txn_id && outParsed.txn_id === inParsed.txn_id),
        amount_match:
            outParsed.amount !== null &&
            inParsed.amount !== null &&
            roundClientMoney(outParsed.amount) === roundClientMoney(inParsed.amount),
        datetime_match: Boolean(outParsed.datetime && inParsed.datetime && outParsed.datetime === inParsed.datetime),
        expected_amount_match:
            expectedAmount === null ||
            expectedAmount <= 0 ||
            (inParsed.amount !== null && roundClientMoney(inParsed.amount) === roundClientMoney(expectedAmount))
    };

    const score = Object.values(checks).filter(Boolean).length;
    const status =
        checks.direction_ok && checks.txn_match && checks.amount_match && checks.expected_amount_match
            ? 'CROSS_MATCHED'
            : 'MISMATCH_OR_INCOMPLETE';

    return {
        status,
        score,
        checks,
        merged_fields: {
            sender_account: inParsed.sender_account || outParsed.sender_account || '',
            receiver_account: outParsed.receiver_account || inParsed.receiver_account || '',
            amount: inParsed.amount ?? outParsed.amount ?? null,
            txn_id: inParsed.txn_id || outParsed.txn_id || '',
            datetime: inParsed.datetime || outParsed.datetime || ''
        }
    };
}

/* =========================================================================
 * MOBILE BANKING SMS MODAL BRIDGE (SHARED ACROSS 3 FLOWS + PROXY SUBMIT)
 * ========================================================================= */
function ensureMobileBankingSmsModal() {
    let modal = document.getElementById('sigmaSmsCrossCheckModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'sigmaSmsCrossCheckModal';
    modal.className = 'hidden fixed inset-0 z-[160] bg-black/85 backdrop-blur-sm flex items-center justify-center p-3';
    modal.innerHTML = `
        <div class="bg-[#131822] border border-slate-700 w-full max-w-lg rounded-2xl p-5 shadow-2xl space-y-3 text-xs text-slate-200">
            <div class="flex items-center justify-between border-b border-slate-800 pb-2.5">
                <div>
                    <h3 class="text-sm font-bold text-white">${safeEscapeHtml(SIGMA_MOBILE_BANKING_CONFIG.label)}</h3>
                    <p class="text-[11px] text-slate-400">Net Payable: <span id="smsModalExpectedAmount" class="text-emerald-400 font-mono font-bold">৳ 0.00</span> • Context: <span id="smsModalContextType" class="text-indigo-300 font-mono"></span></p>
                </div>
                <button type="button" id="closeSmsCrossCheckModalBtn" class="text-slate-400 hover:text-white text-base font-bold px-2 cursor-pointer">✕</button>
            </div>

            <div class="space-y-2">
                <div>
                    <label class="block text-[11px] font-semibold text-slate-300 mb-1">Outgoing SMS (Payment to ...)</label>
                    <textarea id="smsOutgoingInput" rows="2" placeholder="Payment to 017... Amount Tk 100 TxnID ABC123 18/12/2026 21:40" class="w-full bg-[#0b0f17] border border-slate-700 rounded-xl p-2.5 text-xs text-white focus:outline-none focus:border-emerald-500"></textarea>
                </div>
                <div>
                    <label class="block text-[11px] font-semibold text-slate-300 mb-1">Incoming SMS (Received from ...)</label>
                    <textarea id="smsIncomingInput" rows="2" placeholder="Received from 017... Amount Tk 100 TxnID ABC123 18/12/2026 21:40" class="w-full bg-[#0b0f17] border border-slate-700 rounded-xl p-2.5 text-xs text-white focus:outline-none focus:border-emerald-500"></textarea>
                </div>
            </div>

            <div class="flex items-center justify-between bg-[#0b0f17] border border-slate-800 rounded-xl px-3 py-2">
                <span class="text-[11px] text-slate-400">Cross-Check Status</span>
                <span id="smsCrossCheckBadge" class="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-500/40">MISMATCH_OR_INCOMPLETE (0/5)</span>
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <div>
                    <label class="block text-[10px] text-slate-400 mb-0.5">Sender Account</label>
                    <input id="smsSenderAccountInput" type="text" class="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white" />
                </div>
                <div>
                    <label class="block text-[10px] text-slate-400 mb-0.5">Receiver Account</label>
                    <input id="smsReceiverAccountInput" type="text" class="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white" />
                </div>
                <div>
                    <label class="block text-[10px] text-slate-400 mb-0.5">TxnID / TrxID</label>
                    <input id="smsTxnIdInput" type="text" class="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono uppercase text-white" />
                </div>
                <div>
                    <label class="block text-[10px] text-slate-400 mb-0.5">Amount</label>
                    <input id="smsAmountInput" type="number" step="0.01" class="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white" />
                </div>
                <div class="col-span-2">
                    <label class="block text-[10px] text-slate-400 mb-0.5">Date & Time</label>
                    <input id="smsDatetimeInput" type="text" placeholder="DD/MM/YYYY HH:MM" class="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white" />
                </div>
            </div>

            <div class="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button type="button" id="cancelSmsCrossCheckBtn" class="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer">বাতিল</button>
                <button type="button" id="submitSmsCrossCheckBtn" class="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold cursor-pointer">SMS যাচাই ও সাবমিট</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    return modal;
}

async function submitSmsToRootProxy(payload) {
    const token = safeGetSessionToken('submit_payment_sms');
    const mapped = mapContextToOrderType(payload?.context_type || payload?.meta?.contextType);
    const idempotencyKey = payload?.idempotency_key || createClientIdempotencyKey('sms');

    const enrichedPayload = {
        ...mapped,
        ...payload,
        order_type: payload?.order_type || mapped.order_type,
        request_type: payload?.request_type || mapped.request_type,
        idempotency_key: idempotencyKey
    };

    try {
        const res = await fetch(PROXY_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Idempotency-Key': idempotencyKey,
                ...(token ? { Authorization: `Bearer ${token}` } : {})
            },
            body: JSON.stringify({
                action: 'submit_payment_sms',
                company_id: GLOBAL_COMPANY_ID,
                session_token: token,
                idempotency_key: idempotencyKey,
                payload: enrichedPayload
            })
        });

        const data = await res.json().catch(() => null);
        if (!res.ok) {
            return {
                success: false,
                ok: false,
                status_code: res.status,
                message: data?.message || `সার্ভার ত্রুটি (${res.status})।`
            };
        }
        return data || { success: false, ok: false, message: 'SMS যাচাই ব্যর্থ হয়েছে।' };
    } catch (err) {
        return {
            success: false,
            ok: false,
            message: err?.message || 'নেটওয়ার্ক ত্রুটি: SMS সার্ভারে সংযোগ করা যায়নি।'
        };
    }
}

function openMobileBankingFlowModal({ contextType, netPayable, meta = {}, onSubmit }) {
    const amount = Math.max(0, roundClientMoney(netPayable ?? 0));
    if (window.SigmaMobileBankingModal && typeof window.SigmaMobileBankingModal.open === 'function') {
        return new Promise((resolve, reject) => {
            window.SigmaMobileBankingModal.open({
                contextType,
                netPayable: amount,
                meta,
                onSubmit: async (mfsPayload) => {
                    try {
                        const result = await onSubmit({
                            ...mfsPayload,
                            payment_method: SIGMA_MOBILE_BANKING_CONFIG.label,
                            mobile_banking: true
                        });
                        resolve(result);
                        return result;
                    } catch (err) {
                        reject(err);
                        throw err;
                    }
                }
            });
        });
    }

    const modal = ensureMobileBankingSmsModal();
    document.getElementById('smsModalExpectedAmount').textContent = safeFormatMoney(amount);
    document.getElementById('smsModalContextType').textContent = String(contextType || 'MOBILE_BANKING_SMS');

    const outEl = document.getElementById('smsOutgoingInput');
    const inEl = document.getElementById('smsIncomingInput');
    const senderEl = document.getElementById('smsSenderAccountInput');
    const receiverEl = document.getElementById('smsReceiverAccountInput');
    const txnEl = document.getElementById('smsTxnIdInput');
    const amtEl = document.getElementById('smsAmountInput');
    const dtEl = document.getElementById('smsDatetimeInput');
    const badgeEl = document.getElementById('smsCrossCheckBadge');
    const submitBtn = document.getElementById('submitSmsCrossCheckBtn');

    outEl.value = '';
    inEl.value = '';
    senderEl.value = '';
    receiverEl.value = '';
    txnEl.value = '';
    amtEl.value = amount > 0 ? String(amount) : '';
    dtEl.value = '';
    if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'SMS যাচাই ও সাবমিট';
    }

    const runLiveParse = () => {
        const check = crossCheckClientSmsPair(outEl.value, inEl.value, amount > 0 ? amount : null);
        const m = check.merged_fields;
        if (m.sender_account) senderEl.value = m.sender_account;
        if (m.receiver_account) receiverEl.value = m.receiver_account;
        if (m.txn_id) txnEl.value = m.txn_id;
        if (m.amount !== null) amtEl.value = String(m.amount);
        if (m.datetime) dtEl.value = m.datetime;

        badgeEl.textContent = `${check.status} (${check.score}/5)`;
        badgeEl.className = check.status === 'CROSS_MATCHED'
            ? 'text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-500/40'
            : 'text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-500/40';
        return check;
    };

    runLiveParse();
    outEl.oninput = runLiveParse;
    inEl.oninput = runLiveParse;

    const flowIdempotencyKey = createClientIdempotencyKey('mb_flow');

    return new Promise((resolve) => {
        const cleanup = () => {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'SMS যাচাই ও সাবমিট';
            }
            safeCloseModal('sigmaSmsCrossCheckModal');
        };

        document.getElementById('closeSmsCrossCheckModalBtn').onclick = () => {
            cleanup();
            resolve({ success: false, cancelled: true, message: 'Mobile Banking SMS বাতিল করা হয়েছে।' });
        };

        document.getElementById('cancelSmsCrossCheckBtn').onclick = () => {
            cleanup();
            resolve({ success: false, cancelled: true, message: 'Mobile Banking SMS বাতিল করা হয়েছে।' });
        };

        submitBtn.onclick = async () => {
            if (submitBtn.disabled) return;

            const check = runLiveParse();
            const txnId = safeSanitizeText(txnEl.value || '', 64).toUpperCase();
            const senderAccount = normalizeClientPhoneDigits(senderEl.value || '');
            const receiverAccount = normalizeClientPhoneDigits(receiverEl.value || '');
            const parsedAmount = roundClientMoney(amtEl.value || amount);
            const dtRaw = safeSanitizeText(dtEl.value || '', 40);

            if (!txnId || !(parsedAmount > 0)) {
                safeShowToast('সঠিক TxnID এবং Amount দিন।', 'warn');
                return;
            }

            submitBtn.disabled = true;
            submitBtn.textContent = 'যাচাই হচ্ছে...';

            const smsPayload = {
                context_type: contextType,
                net_payable: amount,
                amount: parsedAmount,
                outgoing_sms: safeSanitizeText(outEl.value || '', 500),
                incoming_sms: safeSanitizeText(inEl.value || '', 500),
                sender_account: senderAccount,
                sender_mobile: senderAccount,
                receiver_account: receiverAccount,
                txn_id: txnId,
                trx_id: txnId,
                sms_datetime_raw: dtRaw,
                cross_check_status: check.status,
                payment_method: SIGMA_MOBILE_BANKING_CONFIG.label,
                mobile_banking: true,
                idempotency_key: flowIdempotencyKey,
                meta
            };

            const proxyRes = await submitSmsToRootProxy(smsPayload);
            if (!proxyRes?.ok && !proxyRes?.success) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'SMS যাচাই ও সাবমিট';
                safeShowToast(proxyRes?.message || 'SMS যাচাই ব্যর্থ হয়েছে।', 'error');
                return;
            }

            const serverStatus = proxyRes.status || 'wait_for_admin_approval';
            const serverVerified = Boolean(proxyRes.sms_verified ?? (serverStatus === 'verified' || serverStatus === 'approved'));

            cleanup();
            const result = await onSubmit({
                ...smsPayload,
                gateway_ref: proxyRes.gateway_ref || txnId,
                cross_check: proxyRes.cross_check || check,
                sms_status: serverStatus,
                sms_verified: serverVerified
            });
            resolve(result);
        };

        safeOpenModal('sigmaSmsCrossCheckModal');
    });
}

function showSmsSubmitBanner(boxId, message, trxId) {
    const box = document.getElementById(boxId);
    if (!box) return;
    box.className = 'p-3 rounded-xl bg-emerald-950/80 border border-emerald-400/60 text-emerald-200 text-xs font-semibold space-y-1';
    box.innerHTML = `
        <div class="font-bold text-emerald-300">${safeEscapeHtml(SIGMA_MOBILE_BANKING_CONFIG.label)}</div>
        <div>${safeEscapeHtml(message)}</div>
        <div class="font-mono text-[11px] text-emerald-400">TxnID: ${safeEscapeHtml(trxId)}</div>
    `;
    box.classList.remove('hidden');
    box.style.display = 'block';
}
