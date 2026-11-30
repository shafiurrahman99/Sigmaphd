const PROXY_ENDPOINTS = ['/api/route-proxy', '/api/root-proxy'];
const TOKEN_KEYS = ['sigma_admin_session_token', 'sigma_session_token'];

const approvalState = {
    companyId: '101',
    pendingLicenses: [],
    pendingValidity: [],
    revealedKeys: new Set(),
    activeProxy: null
};

export function setAdminSessionToken(token) {
    const clean = String(token || '').trim();
    if (!clean) return;
    window.__SIGMA_ADMIN_TOKEN = clean;
    window.__SIGMA_SESSION_TOKEN = clean;
    try {
        TOKEN_KEYS.forEach((k) => sessionStorage.setItem(k, clean));
    } catch (_) {}
}

export function getAdminSessionToken() {
    if (window.__SIGMA_ADMIN_TOKEN) return window.__SIGMA_ADMIN_TOKEN;
    if (window.__SIGMA_SESSION_TOKEN) return window.__SIGMA_SESSION_TOKEN;
    try {
        for (const k of TOKEN_KEYS) {
            const stored = sessionStorage.getItem(k);
            if (stored) {
                window.__SIGMA_ADMIN_TOKEN = stored;
                window.__SIGMA_SESSION_TOKEN = stored;
                return stored;
            }
        }
    } catch (_) {}
    return '';
}

function clearAdminSessionToken() {
    window.__SIGMA_ADMIN_TOKEN = '';
    window.__SIGMA_SESSION_TOKEN = '';
    try {
        TOKEN_KEYS.forEach((k) => sessionStorage.removeItem(k));
    } catch (_) {}
}

function escapeHtml(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeId(val) {
    return String(val ?? '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64);
}

function setStatusBanner(msg, type = 'info') {
    const banner = document.getElementById('pendingApprovalStatusBanner');
    if (!banner) return;
    banner.classList.remove('hidden', 'bg-emerald-100', 'text-emerald-800', 'bg-rose-100', 'text-rose-800', 'bg-amber-100', 'text-amber-800');
    if (type === 'success') banner.classList.add('bg-emerald-100', 'text-emerald-800');
    else if (type === 'error') banner.classList.add('bg-rose-100', 'text-rose-800');
    else banner.classList.add('bg-amber-100', 'text-amber-800');
    banner.textContent = String(msg || '');
}

async function callProxy(action, payload = {}, companyId = approvalState.companyId) {
    const token = getAdminSessionToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const bodyStr = JSON.stringify({
        action,
        company_id: sanitizeId(companyId || '101') || '101',
        session_token: token || undefined,
        payload
    });

    const candidates = approvalState.activeProxy
        ? [approvalState.activeProxy, ...PROXY_ENDPOINTS.filter((u) => u !== approvalState.activeProxy)]
        : PROXY_ENDPOINTS;

    let lastErr = null;
    for (const url of candidates) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers,
                body: bodyStr
            });

            if (res.status === 404) {
                lastErr = new Error(`Proxy route not found (${url})`);
                continue;
            }

            const data = await res.json().catch(() => ({}));
            approvalState.activeProxy = url;

            if (data?.session_token) {
                setAdminSessionToken(data.session_token);
            }

            if (!res.ok || data?.success === false) {
                throw new Error(data?.message || `Proxy request failed (${res.status})`);
            }

            return data;
        } catch (err) {
            lastErr = err;
        }
    }

    throw lastErr || new Error('Proxy request failed');
}

export async function loginAdminForPendingApprovals(userName, password, companyId = '101') {
    const cleanComp = sanitizeId(companyId || '101') || '101';
    const data = await callProxy('authenticate_user', {
        user_name: String(userName || '').trim(),
        password: String(password || '').trim()
    }, cleanComp);

    if (data?.session_token) {
        setAdminSessionToken(data.session_token);
    }
    approvalState.companyId = cleanComp;
    try {
        sessionStorage.setItem('active_company_id', cleanComp);
        if (data?.user) {
            sessionStorage.setItem('sigma_current_user', JSON.stringify(data.user));
        }
    } catch (_) {}

    return data;
}

export async function loadPendingApprovals(companyId = approvalState.companyId) {
    const cleanComp = sanitizeId(companyId || '101') || '101';
    approvalState.companyId = cleanComp;

    const compLabel = document.getElementById('pendingCompanyIdLabel');
    if (compLabel) compLabel.textContent = cleanComp;

    try {
        const res = await callProxy('fetch_pending_approvals', { company_id: cleanComp }, cleanComp);
        approvalState.pendingLicenses = Array.isArray(res.pending_licenses) ? res.pending_licenses : [];
        approvalState.pendingValidity = Array.isArray(res.pending_validity) ? res.pending_validity : [];

        renderPendingSection(
            'pendingLicenseRowsBody',
            approvalState.pendingLicenses,
            'lic',
            `কোম্পানি ${cleanComp}-এর কোনো পেন্ডিং লাইসেন্স অ্যাপ্রুভাল নেই।`
        );
        renderPendingSection(
            'pendingValidityRowsBody',
            approvalState.pendingValidity,
            'val',
            `কোম্পানি ${cleanComp}-এর কোনো পেন্ডিং ভ্যালিডিটি অ্যাপ্রুভাল নেই।`
        );
    } catch (err) {
        setStatusBanner(`ডাটা লোড করা যায়নি: ${err.message}`, 'error');
    }
}

function renderPendingSection(tbodyId, rows, prefix, emptyMsg) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;

    if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="7" class="p-4 text-center text-gray-500">${escapeHtml(emptyMsg)}</td></tr>`;
        return;
    }

    tbody.innerHTML = rows.map((row, idx) => {
        const rawUser = row.user_name || row.user_id || row.buyer_name || 'user';
        const compositeId = row.composite_user_id || `${approvalState.companyId}_${rawUser}`;
        const passwordVal = row.password || '••••';
        const emailVal = row.email || row.buyer_email || 'N/A';
        const mobileVal = row.mobile || row.buyer_mobile || 'N/A';
        const rowKey = `${prefix}_${row.id || idx}`;
        const isShown = approvalState.revealedKeys.has(rowKey);

        return `
            <tr class="hover:bg-slate-50">
                <td class="p-2.5 font-mono font-bold text-slate-900">${escapeHtml(compositeId)}</td>
                <td class="p-2.5 font-semibold text-slate-800">${escapeHtml(rawUser)}</td>
                <td class="p-2.5 font-mono text-slate-700">
                    <span class="mr-1.5">${isShown ? escapeHtml(passwordVal) : '••••••••'}</span>
                    <button type="button" data-toggle-secret="${escapeHtml(rowKey)}" class="px-1.5 py-0.5 text-[10px] rounded bg-slate-200 hover:bg-slate-300 font-bold">
                        ${isShown ? 'Hide' : 'Show'}
                    </button>
                </td>
                <td class="p-2.5 font-mono text-slate-700">${escapeHtml(emailVal)}</td>
                <td class="p-2.5 font-mono text-slate-700">${escapeHtml(mobileVal)}</td>
                <td class="p-2.5">
                    <select id="${prefix}_decision_${idx}" class="border border-slate-300 rounded px-2 py-1 text-xs font-bold bg-white">
                        <option value="Approved" selected>Approved</option>
                        <option value="Rejected">Rejected</option>
                    </select>
                </td>
                <td class="p-2.5 text-right">
                    <button type="button" data-save-approval="${prefix}:${idx}" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow">
                        Save
                    </button>
                </td>
            </tr>
        `;
    }).join('');
}

export async function savePendingApproval(prefix, index) {
    const isValidity = prefix === 'val';
    const list = isValidity ? approvalState.pendingValidity : approvalState.pendingLicenses;
    const row = list[index];
    if (!row) return;

    const selectEl = document.getElementById(`${prefix}_decision_${index}`);
    const decision = selectEl?.value === 'Rejected' ? 'Rejected' : 'Approved';

    try {
        await callProxy('decide_pending_approval', {
            approval_type: isValidity ? 'validity' : 'license',
            request_id: Number(row.id),
            decision,
            company_id: approvalState.companyId
        }, approvalState.companyId);

        const compIdDisplay = row.composite_user_id || `${approvalState.companyId}_${row.user_name || row.user_id || ''}`;
        setStatusBanner(`✓ ${compIdDisplay} — ${decision} সেভ হয়েছে!`, 'success');
        await loadPendingApprovals(approvalState.companyId);
    } catch (err) {
        setStatusBanner(`✕ সেভ করা যায়নি: ${err.message}`, 'error');
    }
}

function getActiveCompanyId() {
    try {
        const hashMatch = (window.location.hash || '').match(/company-([a-zA-Z0-9_.-]+)/i);
        if (hashMatch?.[1]) return sanitizeId(hashMatch[1]) || '101';
        const saved = sessionStorage.getItem('active_company_id');
        if (saved) return sanitizeId(saved) || '101';
    } catch (_) {}
    return sanitizeId(approvalState.companyId || '101') || '101';
}

function showFormFeedback(form, message, isError = true) {
    if (!form) return;
    let box = form.querySelector('#erpInlineAuthFeedback');
    if (!box) {
        box = document.createElement('div');
        box.id = 'erpInlineAuthFeedback';
        box.className = 'mt-3 p-2.5 rounded-lg text-xs font-semibold text-center border';
        form.appendChild(box);
    }
    box.classList.remove('hidden', 'bg-rose-500/20', 'text-rose-200', 'border-rose-400/40', 'bg-emerald-500/20', 'text-emerald-200', 'border-emerald-400/40');
    if (isError) {
        box.classList.add('bg-rose-500/20', 'text-rose-200', 'border-rose-400/40');
    } else {
        box.classList.add('bg-emerald-500/20', 'text-emerald-200', 'border-emerald-400/40');
    }
    box.textContent = String(message || '');
}

async function handleBoundSignInSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const userInput = form.querySelector('input[type="text"], input[name*="user" i], #loginUsername, #username');
    const passInput = form.querySelector('input[type="password"], input[name*="pass" i], #loginPassword, #password');
    const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');

    const userName = String(userInput?.value || '').trim();
    const password = String(passInput?.value || '').trim();
    const companyId = getActiveCompanyId();

    if (!userName || !password) {
        showFormFeedback(form, 'ইউজারনেম এবং পাসওয়ার্ড দিন।', true);
        return;
    }

    const prevText = submitBtn ? submitBtn.textContent : 'Sign In';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Signing In...';
    }

    try {
        const res = await loginAdminForPendingApprovals(userName, password, companyId);
        showFormFeedback(form, 'লগইন সফল হয়েছে!', false);

        if (typeof window.onErpAuthenticated === 'function') {
            window.onErpAuthenticated(res);
        } else {
            const loginBox = form.closest('[id*="login" i], [class*="login" i]') || form.parentElement;
            const dashBox = document.getElementById('dashboardView') || document.getElementById('erpDashboard');
            if (loginBox && dashBox) {
                loginBox.classList.add('hidden');
                dashBox.classList.remove('hidden');
            }
        }
    } catch (err) {
        clearAdminSessionToken();
        showFormFeedback(form, err.message || 'লগইন ব্যর্থ হয়েছে।', true);
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = prevText;
        }
    }
}

function openBuyNewIdDialog() {
    let modal = document.getElementById('erpBuyNewIdModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'erpBuyNewIdModal';
        modal.className = 'fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-slate-900 text-white border border-slate-700 rounded-2xl p-5 w-full max-w-sm space-y-3 shadow-2xl">
                <div class="flex items-center justify-between border-b border-slate-700 pb-2">
                    <h3 class="text-sm font-bold text-emerald-400">নতুন আইডি / লাইসেন্স রিকোয়েস্ট</h3>
                    <button type="button" id="closeErpBuyIdModal" class="text-slate-400 hover:text-white text-sm font-bold">✕</button>
                </div>
                <form id="erpBuyNewIdForm" class="space-y-2.5 text-xs">
                    <input type="text" id="erpBuyName" required placeholder="আপনার পূর্ণ নাম" class="w-full px-3 py-2 rounded-lg bg-slate-800 border border-slate-600 text-white">
                    <input type="text" id="erpBuyMobile" required placeholder="মোবাইল নম্বর" class="w-full px-3 py-2 rounded-lg bg-slate-800 border border-slate-600 text-white">
                    <input type="email" id="erpBuyEmail" placeholder="ইমেইল (ঐচ্ছিক)" class="w-full px-3 py-2 rounded-lg bg-slate-800 border border-slate-600 text-white">
                    <div id="erpBuyStatus" class="hidden p-2 rounded text-center font-semibold"></div>
                    <button type="submit" id="erpBuySubmitBtn" class="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-bold text-white">রিকোয়েস্ট পাঠান</button>
                </form>
            </div>
        `;
        document.body.appendChild(modal);

        modal.addEventListener('click', (e) => {
            if (e.target === modal || e.target.id === 'closeErpBuyIdModal') {
                modal.classList.add('hidden');
            }
        });

        modal.querySelector('#erpBuyNewIdForm').addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const statusEl = modal.querySelector('#erpBuyStatus');
            const btnEl = modal.querySelector('#erpBuySubmitBtn');
            const name = modal.querySelector('#erpBuyName').value.trim();
            const mobile = modal.querySelector('#erpBuyMobile').value.trim();
            const email = modal.querySelector('#erpBuyEmail').value.trim();

            btnEl.disabled = true;
            btnEl.textContent = 'পাঠানো হচ্ছে...';
            statusEl.classList.remove('hidden', 'bg-rose-500/20', 'text-rose-200', 'bg-emerald-500/20', 'text-emerald-200');

            try {
                await callProxy('register_new_license', { name, mobile, email }, getActiveCompanyId());
                statusEl.classList.add('bg-emerald-500/20', 'text-emerald-200');
                statusEl.textContent = 'রিকোয়েস্ট জমা হয়েছে! অ্যাডমিন অ্যাপ্রুভ করলে আইডি সক্রিয় হবে।';
                ev.target.reset();
            } catch (err) {
                statusEl.classList.add('bg-rose-500/20', 'text-rose-200');
                statusEl.textContent = err.message || 'রিকোয়েস্ট পাঠানো যায়নি।';
            } finally {
                btnEl.disabled = false;
                btnEl.textContent = 'রিকোয়েস্ট পাঠান';
            }
        });
    }
    modal.classList.remove('hidden');
}

function bindLoginAndBuyControls() {
    document.querySelectorAll('input[type="password"]').forEach((pwd) => {
        const form = pwd.closest('form');
        if (form && !form.dataset.sigmaAuthBound) {
            form.dataset.sigmaAuthBound = '1';
            form.addEventListener('submit', handleBoundSignInSubmit, true);
        }
    });

    document.querySelectorAll('button, a, input[type="button"]').forEach((el) => {
        const txt = String(el.textContent || el.value || '').trim().toLowerCase();
        if (txt.includes('buy new id') && !el.dataset.sigmaBuyBound) {
            el.dataset.sigmaBuyBound = '1';
            el.addEventListener('click', (e) => {
                e.preventDefault();
                openBuyNewIdDialog();
            }, true);
        }
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindLoginAndBuyControls);
} else {
    bindLoginAndBuyControls();
}

document.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest('[data-toggle-secret]');
    if (toggleBtn) {
        const key = toggleBtn.getAttribute('data-toggle-secret');
        if (!key) return;
        if (approvalState.revealedKeys.has(key)) approvalState.revealedKeys.delete(key);
        else approvalState.revealedKeys.add(key);

        renderPendingSection(
            'pendingLicenseRowsBody',
            approvalState.pendingLicenses,
            'lic',
            `কোম্পানি ${approvalState.companyId}-এর কোনো পেন্ডিং লাইসেন্স অ্যাপ্রুভাল নেই।`
        );
        renderPendingSection(
            'pendingValidityRowsBody',
            approvalState.pendingValidity,
            'val',
            `কোম্পানি ${approvalState.companyId}-এর কোনো পেন্ডিং ভ্যালিডিটি অ্যাপ্রুভাল নেই।`
        );
        return;
    }

    const saveBtn = e.target.closest('[data-save-approval]');
    if (saveBtn) {
        const [prefix, idxStr] = String(saveBtn.getAttribute('data-save-approval') || '').split(':');
        savePendingApproval(prefix, Number(idxStr));
    }
});
