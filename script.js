(function (global) {
  'use strict';

  const BRIDGE_CHANNEL = 'SIGMAPHD_DASHBOARD_BRIDGE';
  const DEFAULT_COMPANY_ID = '101';
  const SESSION_KEYS = ['SIGMA_SESSION_TOKEN', 'sigmaphd_session_token', 'sigma_session_token'];
  const SCOPE_KEY = 'sigmaphd_user_scope';

  function createIdempotencyKey(prefix = 'sigma') {
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now()}_${rand}`;
  }

  function getSessionToken() {
    for (const key of SESSION_KEYS) {
      try {
        const val = global.sessionStorage?.getItem(key) || global.localStorage?.getItem(key) || '';
        if (val && String(val).trim()) return String(val).trim();
      } catch (_) {}
    }
    return '';
  }

  function setSessionToken(token) {
    const clean = String(token || '').trim();
    if (!clean) return;
    SESSION_KEYS.forEach((key) => {
      try {
        global.sessionStorage?.setItem(key, clean);
        global.localStorage?.setItem(key, clean);
      } catch (_) {}
    });
  }

  function clearSessionStorage() {
    [...SESSION_KEYS, 'sigma_renewal_token', 'composite_user_id', SCOPE_KEY].forEach((key) => {
      try {
        global.sessionStorage?.removeItem(key);
        global.localStorage?.removeItem(key);
      } catch (_) {}
    });
  }

  function getUserScope() {
    try {
      const raw = global.sessionStorage?.getItem(SCOPE_KEY) || global.localStorage?.getItem(SCOPE_KEY) || '';
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        composite_user_id: String(parsed.composite_user_id || '').trim(),
        user_name: String(parsed.user_name || '').trim(),
        coupon_code: String(parsed.coupon_code || '').trim(),
        wallet_balance: Number(parsed.wallet_balance || 0)
      };
    } catch (_) {
      return { composite_user_id: '', user_name: '', coupon_code: '', wallet_balance: 0 };
    }
  }

  function setUserScope(scope = {}) {
    const current = getUserScope();
    const next = {
      composite_user_id: String(scope.composite_user_id ?? current.composite_user_id ?? '').trim(),
      user_name: String(scope.user_name ?? current.user_name ?? '').trim(),
      coupon_code: String(scope.coupon_code ?? current.coupon_code ?? '').trim(),
      wallet_balance: Number(scope.wallet_balance ?? current.wallet_balance ?? 0)
    };
    const serialized = JSON.stringify(next);
    try {
      global.sessionStorage?.setItem(SCOPE_KEY, serialized);
      global.localStorage?.setItem(SCOPE_KEY, serialized);
    } catch (_) {}
    global.ACTIVE_COMPOSITE_USER_ID = next.composite_user_id;
    return next;
  }

  function generateCouponFromMobile(mobile) {
    const digits = String(mobile || '').replace(/\D/g, '');
    if (digits.length < 4) return '';
    return digits.slice(-4);
  }

  function normalizeTxnId(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
  }

  function parsePaymentSms(rawText) {
    const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!raw) return null;

    const channel = /bkash/i.test(raw) ? 'bkash' : /rocket/i.test(raw) ? 'rocket' : 'nagad';
    const recvMatch = raw.match(/\b(?:to|uddokta)\s*(?:A\/C\s*[:\-]?\s*)?[:\-]?\s*['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i);
    const senderMatch = raw.match(/\b(?:from|sender)\s*[:\-]?\s*['"]?(\+?880\d{10}|01\d{9}|\*+\d{2,6})['"]?/i);
    const amtMatch = raw.match(/\b(?:Tk\.?|BDT)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const trxMatch = raw.match(/\b(?:TxnID|TxnId|TrxID|TrxId)\s*[:#-]?\s*([A-Z0-9]{5,25})\b/i);
    const dtMatch = raw.match(/(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}(?:\s+[01]?\d:[0-5]\d)?)/i);

    return {
      mfs_channel: channel,
      receiver_account: recvMatch ? recvMatch[1] : '',
      sender_account: senderMatch ? senderMatch[1] : '',
      amount: amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null,
      txn_id: trxMatch ? normalizeTxnId(trxMatch[1]) : '',
      payment_datetime: dtMatch ? dtMatch[1] : '',
      raw_message: raw
    };
  }

  async function callProxy(endpoint, action, payload = {}, companyId = DEFAULT_COMPANY_ID, options = {}) {
    const token = getSessionToken();
    const scope = getUserScope();
    const headers = {
      'Content-Type': 'application/json',
      'X-Idempotency-Key': options.idempotencyKey || createIdempotencyKey(action)
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers['x-sigma-session'] = token;
    }

    const body = {
      action,
      company_id: String(companyId || global.GLOBAL_COMPANY_ID || DEFAULT_COMPANY_ID),
      payload: {
        composite_user_id: scope.composite_user_id || global.ACTIVE_COMPOSITE_USER_ID || '',
        ...payload
      }
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    const data = await res.json().catch(() => ({
      success: false,
      message: 'Invalid JSON response from proxy'
    }));

    if (res.status === 401 || res.status === 403) {
      if (typeof options.onUnauthorized === 'function') {
        options.onUnauthorized(data);
      }
      return { success: false, status: res.status, message: data.message || 'Unauthorized' };
    }

    if (!res.ok && data.success === undefined) {
      return { success: false, status: res.status, message: data.message || `HTTP ${res.status}` };
    }

    return data;
  }

  function callRootProxy(action, payload = {}, companyId = DEFAULT_COMPANY_ID, options = {}) {
    return callProxy('/api/root-proxy', action, payload, companyId, options);
  }

  function callApprovalProxy(action, payload = {}, companyId = DEFAULT_COMPANY_ID, options = {}) {
    return callProxy('/api/approval-proxy', action, payload, companyId, options);
  }

  function postBridgeMessage(targetWindow, type, payload = {}, extra = {}) {
    if (!targetWindow || !global.location?.origin) return;
    targetWindow.postMessage({
      channel: BRIDGE_CHANNEL,
      type,
      payload,
      ...extra
    }, global.location.origin);
  }

  function formatMoneyBDT(value) {
    return '৳ ' + Number(value || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  global.SigmaClient = {
    BRIDGE_CHANNEL,
    DEFAULT_COMPANY_ID,
    createIdempotencyKey,
    getSessionToken,
    setSessionToken,
    clearSessionStorage,
    getUserScope,
    setUserScope,
    generateCouponFromMobile,
    normalizeTxnId,
    parsePaymentSms,
    callRootProxy,
    callApprovalProxy,
    postBridgeMessage,
    formatMoneyBDT
  };

  global.createClientIdempotencyKey = createIdempotencyKey;
  global.getSigmaSessionToken = getSessionToken;
  global.normalizeTxnIdClient = normalizeTxnId;
})(typeof window !== 'undefined' ? window : globalThis);
