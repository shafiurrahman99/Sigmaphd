const PROXY_ENDPOINT = '/api/root-proxy';
const TOKEN_KEY = 'sigma_admin_session_token';

const approvalState = {
    companyId: '101',
    pendingLicenses: [],
    pendingValidity: [],
    revealedKeys: new Set()
};

export function setAdminSessionToken(token) {
    const clean = String(token || '').trim();
    if (!clean) return;
    window.__SIGMA_ADMIN_TOKEN = clean;
    try {
        sessionStorage.setItem(TOKEN_KEY, clean);
    } catch (_) {}
}

export function getAdminSessionToken() {
    if (window.__SIGMA_ADMIN_TOKEN) return window.__SIGMA_ADMIN_TOKEN;
    try {
        const stored = sessionStorage.getItem(TOKEN_KEY);
        if (stored) {
            window.__SIGMA_ADMIN_TOKEN = stored;
            return stored;
        }
    } catch (_) {}
    return '';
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

    const res = await fetch(PROXY_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            action,
            company_id: sanitizeId(companyId || '101'),
            session_token: token,
            payload
        })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
        throw new Error(data.message || 'Proxy request failed');
    }
    return data;
}

export async function loginAdminForPendingApprovals(userName, password, companyId = '101') {
    const cleanComp = sanitizeId(companyId || '101') || '101';
    const data = await callProxy('authenticate_user', {
        user_name: String(userName || '').trim(),
        password: String(password || '').trim()
    }, cleanComp);

    if (data.session_token) {
        setAdminSessionToken(data.session_token);
    }
    approvalState.companyId = cleanComp;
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
