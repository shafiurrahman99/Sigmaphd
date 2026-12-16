/* =========================================================
   Sigma PhD / Multi-Tenant Business System - Full script.js
   All Buttons Wired + SMS Verification + Cumulative Payment
   ========================================================= */

const PROXY_ENDPOINT = '/api/root-proxy';
const DEFAULT_COMPANY_ID = String(window.SIGMA_COMPANY_ID || '101').trim() || '101';
const STORAGE_KEYS = {
    SESSION_TOKEN: 'sigmaphd_session_token',
    USER_DATA: 'sigmaphd_user_data',
    ADMIN_TOKEN: 'sigmaphd_admin_token',
    ADMIN_ROLE: 'sigmaphd_admin_role',
    ACTIVE_SECTION: 'sigmaphd_active_section'
};

const AppState = {
    sessionToken: '',
    adminToken: '',
    adminRole: '',
    user: null,
    companyId: DEFAULT_COMPANY_ID,
    pricingConfig: null,
    cumulativePaidAmount: 0,
    paymentCount: 0,
    recentPayments: [],
    incomeExpenses: [],
    loansReceivable: [],
    loansPayable: [],
    dailyExpenses: [],
    monthlySummary: [],
    accounts: [],
    publicChats: [],
    pendingLicenses: [],
    pendingValidity: [],
    validityCart: [],
    useCouponWallet: false,
    lastVerifiedPayment: null,
    _pendingSmsNextStep: null,
    _pendingSmsExpectedAmount: 0
};

/* ------------------------- Utility Helpers ------------------------- */

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function toMoney(val) {
    const num = Number(val);
    return Number.isFinite(num) ? num : 0;
}

function formatMoney(val) {
    return toMoney(val).toFixed(2);
}

function todayIso() {
    return new Date().toISOString().slice(0, 10);
}

function showElement(el, displayVal = 'block') {
    if (!el) return;
    el.style.display = displayVal;
    el.classList.remove('hidden', 'd-none', 'invisible');
}

function hideElement(el) {
    if (!el) return;
    el.style.display = 'none';
    el.classList.add('hidden');
}

function setStatusBanner(message, isError = false) {
    const text = String(message || '').trim();
    if (!text) return;

    const el =
        document.getElementById('status-banner') ||
        document.getElementById('system-status') ||
        document.getElementById('login-status') ||
        document.querySelector('[data-status-banner]');

    if (el) {
        el.textContent = text;
        showElement(el, 'block');
        el.classList.toggle('is-error', Boolean(isError));
        el.classList.toggle('is-success', !isError);
    }

    if (isError) {
        console.warn('[SigmaPhD Notice]:', text);
    }
}

function getAuthToken() {
    return (
        AppState.adminToken ||
        AppState.sessionToken ||
        sessionStorage.getItem(STORAGE_KEYS.ADMIN_TOKEN) ||
        sessionStorage.getItem(STORAGE_KEYS.SESSION_TOKEN) ||
        localStorage.getItem(STORAGE_KEYS.ADMIN_TOKEN) ||
        localStorage.getItem(STORAGE_KEYS.SESSION_TOKEN) ||
        ''
    );
}

function saveSession(token, userObj = null, isAdmin = false) {
    if (token) {
        if (isAdmin) {
            AppState.adminToken = token;
            sessionStorage.setItem(STORAGE_KEYS.ADMIN_TOKEN, token);
            localStorage.setItem(STORAGE_KEYS.ADMIN_TOKEN, token);
        } else {
            AppState.sessionToken = token;
            sessionStorage.setItem(STORAGE_KEYS.SESSION_TOKEN, token);
            localStorage.setItem(STORAGE_KEYS.SESSION_TOKEN, token);
        }
    }
    if (userObj) {
        AppState.user = userObj;
        if (userObj.company_id) {
            AppState.companyId = String(userObj.company_id);
        }
        try {
            sessionStorage.setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(userObj));
            localStorage.setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(userObj));
        } catch (_) {}
    }
    renderUserSessionInfo();
}

function clearSession() {
    AppState.sessionToken = '';
    AppState.adminToken = '';
    AppState.adminRole = '';
    AppState.user = null;
    [
        STORAGE_KEYS.SESSION_TOKEN,
        STORAGE_KEYS.USER_DATA,
        STORAGE_KEYS.ADMIN_TOKEN,
        STORAGE_KEYS.ADMIN_ROLE
    ].forEach((k) => {
        sessionStorage.removeItem(k);
        localStorage.removeItem(k);
    });
    renderUserSessionInfo();
}

function restoreSession() {
    AppState.sessionToken =
        sessionStorage.getItem(STORAGE_KEYS.SESSION_TOKEN) ||
        localStorage.getItem(STORAGE_KEYS.SESSION_TOKEN) ||
        '';
    AppState.adminToken =
        sessionStorage.getItem(STORAGE_KEYS.ADMIN_TOKEN) ||
        localStorage.getItem(STORAGE_KEYS.ADMIN_TOKEN) ||
        '';
    AppState.adminRole =
        sessionStorage.getItem(STORAGE_KEYS.ADMIN_ROLE) ||
        localStorage.getItem(STORAGE_KEYS.ADMIN_ROLE) ||
        '';

    const rawUser =
        sessionStorage.getItem(STORAGE_KEYS.USER_DATA) ||
        localStorage.getItem(STORAGE_KEYS.USER_DATA) ||
        '';
    if (rawUser) {
        try {
            const parsed = JSON.parse(rawUser);
            if (parsed && typeof parsed === 'object') {
                AppState.user = parsed;
                if (parsed.company_id) AppState.companyId = String(parsed.company_id);
            }
        } catch (_) {}
    }
}

/* ------------------------- Backend API Caller ------------------------- */

async function callBackendApi(action, payload = {}, overrideCompanyId = null) {
    const cid = String(
        overrideCompanyId ||
        payload?.company_id ||
        AppState.user?.company_id ||
        AppState.companyId ||
        DEFAULT_COMPANY_ID
    ).trim();

    const headers = {
        'Content-Type': 'application/json'
    };
    const token = getAuthToken();
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    let res;
    try {
        res = await fetch(PROXY_ENDPOINT, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                action,
                company_id: cid,
                payload
            })
        });
    } catch (_) {
        return {
            success: false,
            message: 'সার্ভারের সাথে সংযোগ করা যাচ্ছে না। নেটওয়ার্ক বা রাউট চেক করুন।'
        };
    }

    let data = null;
    try {
        data = await res.json();
    } catch (_) {
        data = {
            success: false,
            message: `সার্ভার থেকে অপ্রত্যাশিত রেসপন্স এসেছে (HTTP ${res.status})।`
        };
    }

    if (data && typeof data.cumulative_paid_amount === 'number') {
        updateCumulativePaymentDisplay(data.cumulative_paid_amount, data.payment_count, data.recent_payments);
    }

    if (data && data.pricing_config) {
        AppState.pricingConfig = data.pricing_config;
    }

    if (
        res.status === 401 &&
        (data?.open_extend_validity_modal || data?.open_validity_modal || data?.expired)
    ) {
        handleValidityGateResponse(data);
    }

    if (!res.ok && !data.message) {
        data.message = data.error || `Request failed with status ${res.status}`;
    }

    return data;
}

/* ------------------------- Cumulative Payment Feature ------------------------- */

function updateCumulativePaymentDisplay(amountFromServer, countFromServer = null, recentRows = null) {
    if (typeof amountFromServer === 'number' && Number.isFinite(amountFromServer)) {
        AppState.cumulativePaidAmount = Number(amountFromServer.toFixed(2));
    }
    if (typeof countFromServer === 'number' && Number.isFinite(countFromServer)) {
        AppState.paymentCount = countFromServer;
    }
    if (Array.isArray(recentRows)) {
        AppState.recentPayments = recentRows;
    }

    const targets = document.querySelectorAll(
        '#cumulative-payment-amount, [data-cumulative-payment], .cumulative-payment-value'
    );
    targets.forEach((el) => {
        el.textContent = formatMoney(AppState.cumulativePaidAmount);
    });

    const countEl = document.getElementById('cumulative-payment-count');
    if (countEl) {
        countEl.textContent = String(AppState.paymentCount);
    }

    const historyBody = document.getElementById('payment-verifications-tbody');
    if (historyBody && Array.isArray(AppState.recentPayments)) {
        if (!AppState.recentPayments.length) {
            historyBody.innerHTML = '<tr><td colspan="5">কোনো পেমেন্ট রেকর্ড নেই।</td></tr>';
        } else {
            historyBody.innerHTML = AppState.recentPayments
                .map(
                    (row) => `
                <tr>
                    <td>${escapeHtml(row.trx_id || '')}</td>
                    <td>${escapeHtml(row.payment_method || '')}</td>
                    <td>${formatMoney(row.amount)}</td>
                    <td>${escapeHtml(row.status || '')}</td>
                    <td>${escapeHtml(String(row.created_at || '').slice(0, 10))}</td>
                </tr>`
                )
                .join('');
        }
    }
}

/* ------------------------- SMS Verification & Gateway Fallback ------------------------- */

async function submitManualPaymentSms({
    smsText,
    expectedAmount = 0,
    paymentMethod = '',
    senderAccount = '',
    receiverAccount = '',
    compositeUserId = '',
    onNextStep
}) {
    const cleanSms = String(smsText || '').trim();
    if (!cleanSms) {
        return { success: false, message: 'অনুগ্রহ করে বিকাশ, নগদ বা রকেটের পেমেন্ট SMS মেসেজটি দিন।' };
    }

    const res = await callBackendApi('verify_payment_sms', {
        sms_text: cleanSms,
        expected_amount: toMoney(expectedAmount),
        payment_method: paymentMethod || undefined,
        sender_account: senderAccount || undefined,
        receiver_account: receiverAccount || undefined,
        composite_user_id: compositeUserId || AppState.user?.composite_user_id || undefined
    });

    if (!res || !res.success || !res.valid) {
        return {
            success: false,
            message: res?.message || 'SMS ভেরিফিকেশন সম্পন্ন হয়নি। সঠিক TrxID ও অ্যামাউন্ট যাচাই করুন।'
        };
    }

    const paymentPayload = {
        trx_id: res.trx_id,
        gateway_ref: res.trx_id,
        payment_method: res.payment_method || paymentMethod || 'Manual Mobile',
        amount: toMoney(res.amount ?? expectedAmount),
        verified_via: 'MANUAL_SMS',
        verification_record: res.verification_record || null
    };

    AppState.lastVerifiedPayment = paymentPayload;

    if (typeof onNextStep === 'function') {
        await onNextStep(paymentPayload);
    }

    return {
        success: true,
        message: res.message || 'পেমেন্ট SMS ভেরিফাই হয়েছে। পরবর্তী ধাপ সম্পন্ন করা হচ্ছে।',
        payment: paymentPayload,
        data: res
    };
}

function openManualSmsFallbackBox({ expectedAmount = 0, onNextStep, errorMessage = '' }) {
    const box =
        document.getElementById('manual-sms-fallback-box') ||
        document.querySelector('[data-manual-sms-box]');
    if (box) {
        showElement(box, 'block');
    }

    const expectedEl = document.getElementById('sms-expected-amount');
    if (expectedEl) {
        expectedEl.textContent = formatMoney(expectedAmount);
    }

    AppState._pendingSmsNextStep = onNextStep;
    AppState._pendingSmsExpectedAmount = toMoney(expectedAmount);

    if (errorMessage) {
        setStatusBanner(errorMessage, false);
    }
}

async function runPaymentWithManualSmsFallback({
    gatewayTriggerFn,
    expectedAmount = 0,
    onNextStep,
    onManualFallbackRequired
}) {
    const cleanExpected = toMoney(expectedAmount);

    try {
        const gwRes = typeof gatewayTriggerFn === 'function' ? await gatewayTriggerFn() : null;
        if (gwRes && gwRes.success && (gwRes.gateway_ref || gwRes.trx_id)) {
            const paymentPayload = {
                trx_id: gwRes.trx_id || gwRes.gateway_ref,
                gateway_ref: gwRes.gateway_ref || gwRes.trx_id,
                payment_method: gwRes.payment_method || 'Online Payment Gateway',
                amount: toMoney(gwRes.amount ?? cleanExpected),
                verified_via: 'ONLINE_GATEWAY'
            };
            AppState.lastVerifiedPayment = paymentPayload;

            if (typeof onNextStep === 'function') {
                await onNextStep(paymentPayload);
            }
            return { success: true, mode: 'ONLINE_GATEWAY', payment: paymentPayload, data: gwRes };
        }
    } catch (_) {
        // Fallback to manual SMS verification
    }

    if (typeof onManualFallbackRequired === 'function') {
        onManualFallbackRequired({
            expectedAmount: cleanExpected,
            methods: ['bKash', 'Nagad', 'Rocket'],
            verifyAndProceed: async (smsText, paymentMethod = '', senderAccount = '') => {
                return submitManualPaymentSms({
                    smsText,
                    expectedAmount: cleanExpected,
                    paymentMethod,
                    senderAccount,
                    onNextStep
                });
            }
        });
    } else {
        openManualSmsFallbackBox({
            expectedAmount: cleanExpected,
            onNextStep,
            errorMessage: 'অনলাইন পেমেন্ট সম্পন্ন হয়নি। বিকাশ, নগদ বা রকেট পেমেন্টের SMS সাবমিট করুন।'
        });
    }

    return {
        success: false,
        mode: 'MANUAL_SMS_FALLBACK',
        message: 'অনলাইন পেমেন্ট গেটওয়ে পাওয়া যায়নি বা বাতিল হয়েছে। ম্যানুয়াল SMS ভেরিফিকেশন ব্যবহার করুন।'
    };
}

/* ------------------------- Auth & Password Recovery ------------------------- */

function renderUserSessionInfo() {
    const userBadge = document.getElementById('current-user-badge');
    const walletEl = document.getElementById('user-wallet-balance');
    const couponEl = document.getElementById('user-coupon-code');
    const validityEl = document.getElementById('user-validity-status');

    if (userBadge) {
        userBadge.textContent = AppState.user
            ? `${AppState.user.user_name || AppState.user.user_id || 'User'} (${AppState.user.role || 'User'})`
            : AppState.adminToken
                ? `${AppState.adminRole || 'Admin'}`
                : 'Guest';
    }
    if (walletEl) {
        walletEl.textContent = formatMoney(AppState.user?.wallet_balance ?? 0);
    }
    if (couponEl) {
        couponEl.textContent = AppState.user?.coupon_code || AppState.user?.fixed_coupon_code || '-';
    }
    if (validityEl) {
        validityEl.textContent = AppState.user?.validity_expires_at
            ? new Date(AppState.user.validity_expires_at).toLocaleDateString('bn-BD')
            : '-';
    }

    const loginWrapper =
        document.getElementById('login-section') ||
        document.getElementById('auth-section') ||
        document.getElementById('login-card') ||
        document.querySelector('[data-auth-panel]');
    const dashWrapper =
        document.getElementById('dashboard-section') ||
        document.getElementById('app-dashboard') ||
        document.querySelector('[data-dashboard-panel]');

    const isLoggedIn = Boolean(AppState.sessionToken || AppState.adminToken);
    if (loginWrapper && dashWrapper) {
        if (isLoggedIn) {
            hideElement(loginWrapper);
            showElement(dashWrapper, 'block');
        } else {
            showElement(loginWrapper, 'block');
            hideElement(dashWrapper);
        }
    }
}

async function handleUserLogin(userName, password, companyId = null) {
    const cleanUser = String(userName || '').trim();
    const cleanPass = String(password || '').trim();
    if (!cleanUser || !cleanPass) {
        setStatusBanner('ইউজারনেম এবং পাসওয়ার্ড দিন।', true);
        return { success: false, message: 'ইউজারনেম এবং পাসওয়ার্ড দিন।' };
    }

    const res = await callBackendApi(
        'authenticate_user',
        {
            user_name: cleanUser,
            password: cleanPass
        },
        companyId
    );

    if (!res?.success) {
        setStatusBanner(res?.message || 'ভুল ইউজারনেম অথবা পাসওয়ার্ড!', true);
        return res;
    }

    saveSession(res.session_token, res.user, false);
    setStatusBanner('সফলভাবে লগইন হয়েছে।', false);

    if (res.open_extend_validity_modal || res.open_validity_modal) {
        handleValidityGateResponse(res);
    } else {
        await refreshDashboardData();
    }
    return res;
}

async function handleAdminLogin(username, password, companyId = null) {
    const cleanAdmin = String(username || '').trim();
    const cleanPass = String(password || '').trim();
    if (!cleanAdmin || !cleanPass) {
        setStatusBanner('অ্যাডমিন আইডি এবং পাসওয়ার্ড দিন।', true);
        return { success: false, message: 'অ্যাডমিন আইডি এবং পাসওয়ার্ড দিন।' };
    }

    const res = await callBackendApi(
        'auth_login',
        {
            username: cleanAdmin,
            password: cleanPass
        },
        companyId
    );

    if (!res?.success) {
        setStatusBanner(res?.message || 'ভুল অ্যাডমিন আইডি বা পাসওয়ার্ড!', true);
        return res;
    }

    AppState.adminRole = res.role || 'SuperAdmin';
    sessionStorage.setItem(STORAGE_KEYS.ADMIN_ROLE, AppState.adminRole);
    localStorage.setItem(STORAGE_KEYS.ADMIN_ROLE, AppState.adminRole);
    saveSession(res.session_token, null, true);
    setStatusBanner('অ্যাডমিন সেশন সক্রিয় হয়েছে।', false);
    await fetchAdminQueues();
    return res;
}

async function handleSmartLogin(identifier, password, mode = 'auto', companyId = null) {
    const cleanId = String(identifier || '').trim();
    const cleanPass = String(password || '').trim();

    if (mode === 'admin') {
        return handleAdminLogin(cleanId, cleanPass, companyId);
    }
    if (mode === 'user') {
        return handleUserLogin(cleanId, cleanPass, companyId);
    }

    const userRes = await handleUserLogin(cleanId, cleanPass, companyId);
    if (userRes?.success) return userRes;

    const adminRes = await handleAdminLogin(cleanId, cleanPass, companyId);
    if (adminRes?.success) return adminRes;

    setStatusBanner(userRes?.message || adminRes?.message || 'আইডি বা পাসওয়ার্ড সঠিক নয়।', true);
    return userRes;
}

async function handleRecoverPassword(userName, buyerMobile) {
    const res = await callBackendApi('recover_password', {
        user_name: String(userName || '').trim(),
        buyer_mobile: String(buyerMobile || '').trim()
    });
    return res;
}

function renderRecoveryStatus(message, isError = false) {
    const text = String(message || '').trim();
    if (!text) return;

    const modal = findPasswordRecoveryModal();
    const statusBox =
        (modal &&
            modal.querySelector(
                '#recovery-status, #password-recovery-status, [data-recovery-status], .recovery-status, .alert'
            )) ||
        document.getElementById('recovery-status') ||
        document.getElementById('password-recovery-status') ||
        document.querySelector('[data-recovery-status]');

    if (statusBox) {
        statusBox.textContent = text;
        showElement(statusBox, 'block');
        statusBox.classList.toggle('is-error', Boolean(isError));
        statusBox.classList.toggle('is-success', !isError);
    } else {
        setStatusBanner(text, isError);
    }
}

function findPasswordRecoveryModal() {
    return (
        document.getElementById('password-recovery-modal') ||
        document.getElementById('forgot-password-modal') ||
        document.getElementById('recovery-modal') ||
        document.querySelector('[data-password-recovery-modal]') ||
        Array.from(document.querySelectorAll('div, section, dialog')).find((el) =>
            /password recovery/i.test(String(el.textContent || '').slice(0, 120))
        ) ||
        null
    );
}

function openPasswordRecoveryModal() {
    const modal = findPasswordRecoveryModal();
    if (modal) {
        showElement(modal, 'flex');
        if (getComputedStyle(modal).display === 'none') {
            showElement(modal, 'block');
        }
    }

    const loginUserInput = findLoginInputs(document).identifier;
    if (loginUserInput && modal) {
        const recUser = modal.querySelector(
            '#recovery-username, #recover-user-name, [name="user_name"], input[type="text"]'
        );
        if (recUser && !recUser.value) {
            recUser.value = loginUserInput;
        }
    }
}

function closePasswordRecoveryModal() {
    const modal = findPasswordRecoveryModal();
    if (modal) {
        hideElement(modal);
    }
}

async function requestPasswordRecovery(userNameArg, buyerMobileArg) {
    const modal = findPasswordRecoveryModal() || document;
    const textInputs = Array.from(
        modal.querySelectorAll('input[type="text"], input[type="tel"], input:not([type="password"]):not([type="hidden"])')
    );

    const userEl =
        typeof userNameArg === 'string'
            ? null
            : (userNameArg ||
              modal.querySelector('#recovery-username, #recover-user-name, [name="user_name"], [data-recovery-username]') ||
              textInputs[0] ||
              null);

    const mobileEl =
        typeof buyerMobileArg === 'string'
            ? null
            : (buyerMobileArg ||
              modal.querySelector('#recovery-mobile, #recover-buyer-mobile, [name="buyer_mobile"], [name="mobile"], [data-recovery-mobile]') ||
              textInputs[1] ||
              null);

    const userName =
        typeof userNameArg === 'string'
            ? userNameArg.trim()
            : String(userEl?.value || '').trim();

    const buyerMobile =
        typeof buyerMobileArg === 'string'
            ? buyerMobileArg.trim()
            : String(mobileEl?.value || '').trim();

    if (!userName || !buyerMobile) {
        const msg = 'user_name এবং মোবাইল নাম্বার (buyer_mobile) দুটোই দিন।';
        renderRecoveryStatus(msg, true);
        return { success: false, message: msg };
    }

    renderRecoveryStatus('যাচাই করে ইমেইলে নতুন পাসওয়ার্ড পাঠানো হচ্ছে...', false);
    const res = await handleRecoverPassword(userName, buyerMobile);
    const msg =
        res?.message ||
        res?.error ||
        (res?.success ? 'নতুন পাসওয়ার্ড ইমেইলে পাঠানো হয়েছে।' : 'রিকভারি ব্যর্থ হয়েছে।');
    renderRecoveryStatus(msg, !res?.success);
    return res;
}

async function handleChangePassword(oldPassword, newPassword, newUsername = '') {
    const res = await callBackendApi('user_password_change', {
        old_password: oldPassword,
        new_password: newPassword,
        new_username: newUsername || undefined
    });
    setStatusBanner(res?.message || '', !res?.success);
    return res;
}

/* ------------------------- Dashboard, Ledger & Loans ------------------------- */

async function refreshDashboardData() {
    if (!getAuthToken()) return null;
    const res = await callBackendApi('fetch_dashboard_data', {
        company_id: AppState.companyId
    });
    if (!res?.success) return res;

    AppState.incomeExpenses = Array.isArray(res.income_expenses) ? res.income_expenses : [];
    AppState.loansReceivable = Array.isArray(res.loans_receivable) ? res.loans_receivable : [];
    AppState.loansPayable = Array.isArray(res.loans_payable) ? res.loans_payable : [];
    AppState.dailyExpenses = Array.isArray(res.daily_expenses) ? res.daily_expenses : [];
    AppState.monthlySummary = Array.isArray(res.monthly_summary) ? res.monthly_summary : [];
    AppState.accounts = Array.isArray(res.accounts) ? res.accounts : [];
    AppState.publicChats = Array.isArray(res.public_chats) ? res.public_chats : [];

    updateCumulativePaymentDisplay(
        res.cumulative_paid_amount,
        res.payment_count,
        res.recent_payments
    );
    renderLedgerTable();
    renderLoansTables();
    renderMonthlySummaryTable();
    renderChatsList();
    return res;
}

function renderLedgerTable() {
    const tbody = document.getElementById('income-expense-tbody');
    if (!tbody) return;

    const sorted = [...AppState.incomeExpenses].sort((a, b) => {
        const dCmp = String(b.income_expense_date || '').localeCompare(String(a.income_expense_date || ''));
        if (dCmp !== 0) return dCmp;
        return Number(b.id || 0) - Number(a.id || 0);
    });

    if (!sorted.length) {
        tbody.innerHTML = '<tr><td colspan="5">কোনো আয়/ব্যয়ের এন্ট্রি নেই।</td></tr>';
        return;
    }

    tbody.innerHTML = sorted
        .map(
            (row) => `
        <tr data-id="${escapeHtml(row.id)}">
            <td>${escapeHtml(row.income_expense_date || '')}</td>
            <td>${escapeHtml(row.income_expense_type || '')}</td>
            <td>${escapeHtml(row.income_expense_description || '')}</td>
            <td>${formatMoney(row.income_expense_amount)}</td>
            <td>${escapeHtml(row.income_expense_status || 'Paid')}</td>
        </tr>`
        )
        .join('');
}

function renderLoansTables() {
    const recBody = document.getElementById('loans-receivable-tbody');
    const payBody = document.getElementById('loans-payable-tbody');

    const renderRows = (rows, target) => {
        if (!target) return;
        const sorted = [...rows].sort((a, b) =>
            String(b.loan_records_entry_date || '').localeCompare(String(a.loan_records_entry_date || ''))
        );
        if (!sorted.length) {
            target.innerHTML = '<tr><td colspan="4">কোনো লোন রেকর্ড নেই।</td></tr>';
            return;
        }
        target.innerHTML = sorted
            .map(
                (r) => `
            <tr data-id="${escapeHtml(r.id)}">
                <td>${escapeHtml(r.loan_records_entry_date || '')}</td>
                <td>${escapeHtml(r.loan_records_description || '')}</td>
                <td>${formatMoney(r.loan_records_amount)}</td>
                <td>${escapeHtml(r.loan_records_status || 'Due')}</td>
            </tr>`
            )
            .join('');
    };

    renderRows(AppState.loansReceivable, recBody);
    renderRows(AppState.loansPayable, payBody);
}

function renderMonthlySummaryTable() {
    const tbody = document.getElementById('monthly-summary-tbody');
    if (!tbody) return;
    if (!AppState.monthlySummary.length) {
        tbody.innerHTML = '<tr><td colspan="5">মাসিক সামারি নেই।</td></tr>';
        return;
    }
    tbody.innerHTML = AppState.monthlySummary
        .map(
            (m) => `
        <tr>
            <td>${escapeHtml(m.period || '')}</td>
            <td>${formatMoney(m.total_income)}</td>
            <td>${formatMoney(m.total_expense)}</td>
            <td>${formatMoney(m.total_invest)}</td>
            <td>${formatMoney(m.net_surplus)}</td>
        </tr>`
        )
        .join('');
}

async function saveIncomeExpenseEntry(entry) {
    const res = await callBackendApi('save_income_expense', { record: entry });
    if (res?.success) {
        await refreshDashboardData();
    }
    return res;
}

async function deleteIncomeExpenseIds(ids = []) {
    const res = await callBackendApi('delete_income_expense', { ids });
    if (res?.success) {
        await refreshDashboardData();
    }
    return res;
}

async function saveLoanEntry(entry) {
    const res = await callBackendApi('save_loan', { record: entry });
    if (res?.success) {
        await refreshDashboardData();
    }
    return res;
}

async function settleLoanEntry(id, settledDate = todayIso(), extraAmount = 0) {
    const res = await callBackendApi('settle_loan', {
        id,
        settled_date: settledDate,
        extra_amount: extraAmount,
        status: 'Paid'
    });
    if (res?.success) {
        await refreshDashboardData();
    }
    return res;
}

/* ------------------------- Single License / Lot / Validity ------------------------- */

function openBuyNewIdModalOrSection() {
    const target =
        document.getElementById('buy-new-id-modal') ||
        document.getElementById('new-license-modal') ||
        document.getElementById('buy-new-id-section') ||
        document.getElementById('register-license-section') ||
        document.querySelector('[data-buy-new-id]');

    if (target) {
        showElement(target, 'block');
        target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    previewSingleLicense();
}

async function previewSingleLicense() {
    const res = await callBackendApi('preview_single_license', {
        company_id: AppState.companyId
    });
    if (res?.success && res.summary) {
        renderPriceSummary('single-license-summary', res.summary);
    }
    return res;
}

async function registerSingleLicenseWithPayment(formData, paymentInfo = {}) {
    const res = await callBackendApi('register_new_license', {
        ...formData,
        trx_id: paymentInfo.trx_id || formData.trx_id,
        gateway_ref: paymentInfo.gateway_ref || paymentInfo.trx_id || formData.gateway_ref
    });
    setStatusBanner(res?.message || '', !res?.success);
    return res;
}

async function previewLotPurchase(quantity, useCouponWallet = AppState.useCouponWallet) {
    const res = await callBackendApi('preview_lot_purchase', {
        quantity: Number(quantity || 1),
        use_coupon_wallet: Boolean(useCouponWallet)
    });
    if (res?.success && res.summary) {
        renderPriceSummary('lot-purchase-summary', res.summary);
    }
    return res;
}

async function buyLotWithPayment(lotId, quantity, paymentInfo = {}, useCouponWallet = AppState.useCouponWallet) {
    const res = await callBackendApi('buy_lot', {
        lot_id: String(lotId || '').trim(),
        quantity: Number(quantity || 1),
        use_coupon_wallet: Boolean(useCouponWallet),
        trx_id: paymentInfo.trx_id || paymentInfo.gateway_ref,
        gateway_ref: paymentInfo.gateway_ref || paymentInfo.trx_id
    });
    if (res?.success) {
        await refreshDashboardData();
    }
    setStatusBanner(res?.message || '', !res?.success);
    return res;
}

async function previewValidityCart(items = AppState.validityCart, useCouponWallet = AppState.useCouponWallet) {
    const res = await callBackendApi('preview_validity_cart', {
        items,
        use_coupon_wallet: Boolean(useCouponWallet)
    });
    if (res?.success && res.summary) {
        renderPriceSummary('validity-cart-summary', res.summary);
    }
    return res;
}

async function buyValidityWithPayment(items = AppState.validityCart, paymentInfo = {}, useCouponWallet = AppState.useCouponWallet) {
    const res = await callBackendApi('buy_validity', {
        items,
        use_coupon_wallet: Boolean(useCouponWallet),
        trx_id: paymentInfo.trx_id || paymentInfo.gateway_ref,
        gateway_ref: paymentInfo.gateway_ref || paymentInfo.trx_id
    });
    if (res?.success) {
        await refreshDashboardData();
    }
    setStatusBanner(res?.message || 'ভ্যালিডিটি রিকোয়েস্ট জমা হয়েছে।', !res?.success);
    return res;
}

function handleValidityGateResponse(data) {
    const modal = document.getElementById('validity-extension-modal');
    if (modal) {
        showElement(modal, 'block');
    }
    setStatusBanner(data?.message || 'ভ্যালিডিটি মেয়াদ শেষ হয়েছে বা অনুমোদনের অপেক্ষায় আছে।', true);
}

function renderPriceSummary(containerId, summary) {
    const el = document.getElementById(containerId);
    if (!el || !summary) return;
    el.innerHTML = `
        <div>Subtotal: <strong>${formatMoney(summary.subtotal)}</strong></div>
        <div>Wallet Deducted: <strong>${formatMoney(summary.walletDeducted)}</strong></div>
        <div>VAT (${escapeHtml(summary.vatPct ?? 0)}%): <strong>${formatMoney(summary.vatAmount)}</strong></div>
        <div>Payable: <strong>${formatMoney(summary.payableAmount)}</strong></div>
    `;
}

/* ------------------------- Transfer, Forum & Admin ------------------------- */

async function transferBalance(recipientId, amount) {
    const res = await callBackendApi('balance_transfer', {
        recipient_id: String(recipientId || '').trim(),
        amount: toMoney(amount)
    });
    if (res?.success) {
        await refreshDashboardData();
    }
    setStatusBanner(res?.message || '', !res?.success);
    return res;
}

async function sendForumChat(message, channel = 'Public_Forum') {
    const res = await callBackendApi('send_chat', {
        message: String(message || '').trim(),
        channel
    });
    if (res?.success) {
        await refreshDashboardData();
    }
    return res;
}

function renderChatsList() {
    const list = document.getElementById('forum-chat-list');
    if (!list) return;
    if (!AppState.publicChats.length) {
        list.innerHTML = '<li>কোনো মেসেজ নেই।</li>';
        return;
    }
    list.innerHTML = AppState.publicChats
        .map(
            (m) => `
        <li>
            <strong>${escapeHtml(m.user_name || m.user_id || 'User')}:</strong>
            <span>${escapeHtml(m.message || '')}</span>
        </li>`
        )
        .join('');
}

async function fetchAdminQueues() {
    const res = await callBackendApi('fetch_pending_approvals', {
        company_id: AppState.companyId
    });
    if (res?.success) {
        AppState.pendingLicenses = res.pending_licenses || [];
        AppState.pendingValidity = res.pending_validity || [];
        renderAdminApprovals();
    }
    return res;
}

async function decideAdminApproval(approvalType, requestId, decision = 'Approved', compositeUserId = '') {
    const res = await callBackendApi('decide_pending_approval', {
        approval_type: approvalType,
        request_id: requestId,
        composite_user_id: compositeUserId,
        decision
    });
    if (res?.success) {
        await fetchAdminQueues();
    }
    return res;
}

function renderAdminApprovals() {
    const licList = document.getElementById('pending-licenses-list');
    if (licList) {
        licList.innerHTML = (AppState.pendingLicenses || [])
            .map(
                (item) => `
            <li>
                <span>${escapeHtml(item.buyer_name || item.user_id)} (${escapeHtml(item.status)})</span>
                <button type="button" data-approve-type="license" data-approve-id="${escapeHtml(item.id)}" data-decision="Approved">Approve</button>
                <button type="button" data-approve-type="license" data-approve-id="${escapeHtml(item.id)}" data-decision="Rejected">Reject</button>
            </li>`
            )
            .join('');
    }

    const valList = document.getElementById('pending-validity-list');
    if (valList) {
        valList.innerHTML = (AppState.pendingValidity || [])
            .map(
                (item) => `
            <li>
                <span>${escapeHtml(item.composite_user_id || item.user_id)} - ${escapeHtml(item.days_requested)} Days (Trx: ${escapeHtml(item.trx_id || '-')})</span>
                <button type="button" data-approve-type="validity" data-approve-id="${escapeHtml(item.id)}" data-decision="Approved">Approve</button>
                <button type="button" data-approve-type="validity" data-approve-id="${escapeHtml(item.id)}" data-decision="Rejected">Reject</button>
            </li>`
            )
            .join('');
    }
}

/* ------------------------- Auto Login, Recovery & DOM Wiring ------------------------- */

function findLoginInputs(scope = document) {
    const userInput =
        scope.querySelector('#login-username, #user_name, #username, [name="user_name"], [name="username"]') ||
        scope.querySelector('input[type="text"]');
    const passInput =
        scope.querySelector('#login-password, #password, [name="password"]') ||
        scope.querySelector('input[type="password"]');
    const companyInput =
        scope.querySelector('#login-company-id, #company_id, [name="company_id"]');

    return {
        identifier: userInput ? String(userInput.value || '').trim() : '',
        password: passInput ? String(passInput.value || '').trim() : '',
        companyId: companyInput ? String(companyInput.value || '').trim() : null
    };
}

function bindLoginAndRecoveryHandlers() {
    document.addEventListener('submit', async (e) => {
        const form = e.target;
        if (!(form instanceof HTMLFormElement)) return;

        const modal = findPasswordRecoveryModal();
        if (modal && modal.contains(form)) {
            e.preventDefault();
            await requestPasswordRecovery();
            return;
        }

        const isLoginForm =
            form.matches('#login-form, #auth-form, #admin-login-form, [data-login-form]') ||
            Boolean(form.querySelector('input[type="password"]'));

        if (!isLoginForm) return;
        e.preventDefault();

        const { identifier, password, companyId } = findLoginInputs(form);
        const mode = form.matches('#admin-login-form') || form.dataset.loginMode === 'admin'
            ? 'admin'
            : form.dataset.loginMode === 'user'
                ? 'user'
                : 'auto';

        await handleSmartLogin(identifier, password, mode, companyId);
    });

    document.addEventListener('click', async (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;

        // 1. Sign In button
        const signInBtn = target.closest(
            '#login-btn, #user-login-btn, #admin-login-btn, button[data-action="login"], button[data-login]'
        );
        if (signInBtn) {
            if (signInBtn.closest('form')) return;
            e.preventDefault();
            const container =
                signInBtn.closest('#login-section, #auth-section, .login-box, .auth-box') || document;
            const { identifier, password, companyId } = findLoginInputs(container);
            const mode = signInBtn.id === 'admin-login-btn' || signInBtn.dataset.loginMode === 'admin'
                ? 'admin'
                : signInBtn.id === 'user-login-btn' || signInBtn.dataset.loginMode === 'user'
                    ? 'user'
                    : 'auto';
            await handleSmartLogin(identifier, password, mode, companyId);
            return;
        }

        // 2. Forgot Password button
        const forgotBtn = target.closest(
            '#forgot-password-btn, [data-action="forgot-password"], button, a'
        );
        if (forgotBtn && /forgot password/i.test(String(forgotBtn.textContent || '').trim())) {
            e.preventDefault();
            openPasswordRecoveryModal();
            return;
        }

        // 3. Recovery modal submit ("ক্রস-চেক করে ইমেইলে পাসওয়ার্ড পাঠান") or close (X)
        const modal = findPasswordRecoveryModal();
        if (modal && modal.contains(target)) {
            const btnOrClose = target.closest('button, [role="button"], .close, [data-close-recovery]');
            if (btnOrClose) {
                const rawLabel = String(btnOrClose.textContent || '').trim();
                if (
                    btnOrClose.matches('.close, [data-close-recovery]') ||
                    rawLabel === '×' ||
                    rawLabel === 'X'
                ) {
                    e.preventDefault();
                    closePasswordRecoveryModal();
                    return;
                }
                if (
                    /ইমেইলে পাসওয়ার্ড পাঠান|ক্রস-চেক|recover|send password/i.test(rawLabel) ||
                    btnOrClose.id === 'send-recovery-email-btn'
                ) {
                    e.preventDefault();
                    await requestPasswordRecovery();
                    return;
                }
            }
        }

        // 4. Buy New ID button
        const buyNewIdBtn = target.closest('#buy-new-id-btn, [data-action="buy-new-id"], button, a');
        if (buyNewIdBtn && /buy new id/i.test(String(buyNewIdBtn.textContent || '').trim())) {
            e.preventDefault();
            openBuyNewIdModalOrSection();
            return;
        }

        // 5. Logout button
        const logoutBtn = target.closest('#logout-btn, [data-action="logout"]');
        if (logoutBtn) {
            e.preventDefault();
            clearSession();
            setStatusBanner('লগআউট সম্পন্ন হয়েছে।', false);
        }
    });
}

function bindRadioNavigation() {
    const radios = document.querySelectorAll('input[type="radio"][name="nav_section"], input[type="radio"][data-nav-target]');
    if (!radios.length) return;

    const activateTarget = (targetId) => {
        if (!targetId) return;
        document.querySelectorAll('[data-section-panel]').forEach((panel) => {
            const matches = panel.id === targetId || panel.getAttribute('data-section-panel') === targetId;
            panel.style.display = matches ? 'block' : 'none';
        });
        sessionStorage.setItem(STORAGE_KEYS.ACTIVE_SECTION, targetId);
    };

    radios.forEach((radio) => {
        radio.addEventListener('change', () => {
            if (radio.checked) {
                activateTarget(radio.value || radio.getAttribute('data-nav-target'));
            }
        });
    });

    const checked = Array.from(radios).find((r) => r.checked);
    const savedSection = sessionStorage.getItem(STORAGE_KEYS.ACTIVE_SECTION);
    if (checked) {
        activateTarget(checked.value || checked.getAttribute('data-nav-target'));
    } else if (savedSection) {
        activateTarget(savedSection);
    }
}

function bindManualSmsForm() {
    const submitBtn = document.getElementById('verify-payment-sms-btn');
    const smsInput = document.getElementById('payment-sms-input');
    const methodSelect = document.getElementById('payment-method-select');
    const senderInput = document.getElementById('payment-sender-account');

    if (!submitBtn || !smsInput) return;

    submitBtn.addEventListener('click', async () => {
        const result = await submitManualPaymentSms({
            smsText: smsInput.value,
            expectedAmount: AppState._pendingSmsExpectedAmount || 0,
            paymentMethod: methodSelect ? methodSelect.value : '',
            senderAccount: senderInput ? senderInput.value : '',
            onNextStep: AppState._pendingSmsNextStep
        });
        setStatusBanner(result.message, !result.success);
    });
}

function bindDelegatedActions() {
    document.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-approve-type]');
        if (btn) {
            await decideAdminApproval(
                btn.getAttribute('data-approve-type'),
                btn.getAttribute('data-approve-id'),
                btn.getAttribute('data-decision') || 'Approved'
            );
        }
    });
}

/* Expose global functions & hooks */
window.requestPasswordRecovery = requestPasswordRecovery;
window.openPasswordRecoveryModal = openPasswordRecoveryModal;
window.closePasswordRecoveryModal = closePasswordRecoveryModal;
window.openBuyNewIdModalOrSection = openBuyNewIdModalOrSection;

window.SigmaPaymentHooks = {
    callBackendApi,
    handleUserLogin,
    handleAdminLogin,
    handleSmartLogin,
    requestPasswordRecovery,
    submitManualPaymentSms,
    runPaymentWithManualSmsFallback,
    updateCumulativePaymentDisplay,
    registerSingleLicenseWithPayment,
    buyLotWithPayment,
    buyValidityWithPayment
};

document.addEventListener('DOMContentLoaded', async () => {
    restoreSession();
    renderUserSessionInfo();
    bindLoginAndRecoveryHandlers();
    bindRadioNavigation();
    bindManualSmsForm();
    bindDelegatedActions();

    if (AppState.adminToken && !AppState.sessionToken) {
        await fetchAdminQueues();
    } else if (AppState.sessionToken) {
        await refreshDashboardData();
    }
});
