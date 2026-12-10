const MAIL_FROM = (
    process.env.SIGMAPHD_MAIL_FROM ||
    process.env.MAIL_FROM ||
    'no-reply@sigmaphd.com'
).trim();

const MAIL_SENDER_NAME = (
    process.env.SIGMAPHD_MAIL_SENDER_NAME ||
    process.env.MAIL_SENDER_NAME ||
    'Sigma PhD'
).trim();

const FETCH_TIMEOUT_MS = Number(process.env.MAIL_FETCH_TIMEOUT_MS) || 8000;

// শুধু Brevo
const BREVO_API_KEY = (
    process.env.BREVO_API ||
    process.env.BREVO_API_KEY ||
    process.env.SIGMAPHD_BREVO_API_KEY ||
    ''
).trim();
const BREVO_DAILY_LIMIT = Number(process.env.BREVO_DAILY_LIMIT) || 350;

// দৈনিক ব্যবহার ট্র্যাকার (Brevo)
const dailyUsage = {
    dateKey: '',
    brevoCount: 0
};

function getTodayKey() {
    return new Date().toISOString().slice(0, 10);
}

function syncUsageDate() {
    const today = getTodayKey();
    if (dailyUsage.dateKey !== today) {
        dailyUsage.dateKey = today;
        dailyUsage.brevoCount = 0;
    }
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(email || '').trim());
}

function sanitizeSubject(subject) {
    return String(subject || '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 200);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getCleanSenderName() {
    return (MAIL_SENDER_NAME || 'Sigma PhD').replace(/["<>]/g, '').trim() || 'Sigma PhD';
}

function fetchWithTimeout(url, options = {}) {
    return fetch(url, {
        ...options,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
}

function resolveRecipient(payload = {}) {
    return String(payload.toEmail || payload.to || payload.email || '').trim();
}

function buildCredentialsTemplate({ headingText, introText, fields = [] }) {
    const plainLines = [];
    const htmlParts = [];

    if (introText) {
        plainLines.push(introText);
        htmlParts.push(`<p>${escapeHtml(introText)}</p>`);
    }

    if (headingText) {
        plainLines.push(headingText);
        htmlParts.push(`<p><b>${escapeHtml(headingText)}</b></p>`);
    }

    const fieldHtmlLines = fields.map(
        ({ label, value }) => `<b>${escapeHtml(label)}:</b> <code>${escapeHtml(value ?? '')}</code>`
    );
    const fieldPlainLines = fields.map(
        ({ label, value }) => `${label}: ${value ?? ''}`
    );

    if (fieldPlainLines.length > 0) {
        plainLines.push(fieldPlainLines.join('\n'));
        htmlParts.push(`<p>${fieldHtmlLines.join('<br>')}</p>`);
    }

    return {
        text: plainLines.join('\n'),
        html: htmlParts.join('')
    };
}

// Brevo দিয়ে মেইল পাঠানো
async function sendViaBrevo({ to, subject, text, html }) {
    if (!BREVO_API_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'brevo', reason: 'BREVO_NOT_CONFIGURED' };
    }

    syncUsageDate();
    if (dailyUsage.brevoCount >= BREVO_DAILY_LIMIT) {
        return { ok: false, provider: 'brevo', reason: 'BREVO_DAILY_LIMIT_REACHED' };
    }

    try {
        const res = await fetchWithTimeout('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'api-key': BREVO_API_KEY
            },
            body: JSON.stringify({
                sender: {
                    name: getCleanSenderName(),
                    email: MAIL_FROM
                },
                to: [{ email: to }],
                subject,
                textContent: text,
                htmlContent: html
            })
        });

        const rawText = await res.text().catch(() => '');
        if (!res.ok) {
            if (res.status === 429) {
                dailyUsage.brevoCount = BREVO_DAILY_LIMIT;
            }
            return {
                ok: false,
                provider: 'brevo',
                reason: 'BREVO_ERROR',
                status: res.status,
                detail: rawText
            };
        }

        dailyUsage.brevoCount += 1;
        return { ok: true, provider: 'brevo' };
    } catch (err) {
        return {
            ok: false,
            provider: 'brevo',
            reason: 'BREVO_NETWORK_ERROR',
            detail: err?.message || ''
        };
    }
}

export async function sendSystemEmail({ to, subject, text, html }) {
    const cleanTo = String(to || '').trim();
    if (!isValidEmail(cleanTo)) {
        return { sent: false, reason: 'INVALID_EMAIL' };
    }

    if (!MAIL_FROM) {
        return { sent: false, reason: 'MAIL_FROM_NOT_CONFIGURED' };
    }

    const cleanSubject = sanitizeSubject(subject) || 'Sigma PhD Notification';
    const safeText = String(text ?? '');
    const safeHtml = html != null ? String(html) : `<pre>${escapeHtml(safeText)}</pre>`;

    const finalText = `${safeText}\n\n---\nএটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।`;
    const finalHtml = `${safeHtml}<hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0;"><p style="font-size:12px;color:#6b7280;">এটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।</p>`;

    const brevoRes = await sendViaBrevo({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });

    if (brevoRes.ok) {
        return { sent: true, provider: 'brevo' };
    }

    return {
        sent: false,
        reason: 'BREVO_SEND_FAILED',
        error: brevoRes
    };
}

export async function sendNewLicenseEmail(payload = {}) {
    const { buyerName, userName, password } = payload;
    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName },
            { label: 'Password', value: password }
        ]
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার নতুন আইডি ও পাসওয়ার্ড',
        text: body.text,
        html: body.html
    });
}

export async function sendNewLotEmail(payload = {}) {
    const { lotId, subAccounts = [] } = payload;
    if (!Array.isArray(subAccounts) || subAccounts.length === 0) {
        return { sent: false, reason: 'EMPTY_SUB_ACCOUNTS' };
    }

    const safeLotId = String(lotId ?? '').trim();
    const plainList = subAccounts
        .map((acc, idx) => {
            const u = acc?.user_name ?? '';
            const p = acc?.password ?? '';
            return `${idx + 1}. User Name: ${u} | Password: ${p}`;
        })
        .join('\n');

    const htmlList = subAccounts
        .map((acc, idx) => {
            const u = escapeHtml(acc?.user_name ?? '');
            const p = escapeHtml(acc?.password ?? '');
            return `<li><b>${idx + 1}.</b> User Name: <code>${u}</code> | Password: <code>${p}</code></li>`;
        })
        .join('');

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: `লট ক্রয় সফল — Lot ID: ${safeLotId}`,
        text: `Lot ID: ${safeLotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList}`,
        html: `<p><b>Lot ID:</b> ${escapeHtml(safeLotId)}</p><p><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul>${htmlList}</ul>`
    });
}

export async function sendPasswordChangedEmail(payload = {}) {
    const { newUserName, newPassword } = payload;
    const body = buildCredentialsTemplate({
        introText: 'আপনার অ্যাকাউন্ট আপডেট হয়েছে।',
        fields: [
            { label: 'New User Name', value: newUserName },
            { label: 'New Password', value: newPassword }
        ]
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার নতুন ইউজারনেম ও পাসওয়ার্ড আপডেট হয়েছে',
        text: body.text,
        html: body.html
    });
}

export async function sendPasswordRecoveryEmail(payload = {}) {
    const { userName, newPassword } = payload;
    const body = buildCredentialsTemplate({
        introText: 'আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে নতুন পাসওয়ার্ড সেট করা হয়েছে।',
        fields: [
            { label: 'User Name', value: userName },
            { label: 'New Password', value: newPassword }
        ]
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার অ্যাকাউন্টের নতুন পাসওয়ার্ড রিসেট হয়েছে',
        text: body.text,
        html: body.html
    });
}

export async function sendSoldIdEmail(payload = {}) {
    const { buyerName, userName, password } = payload;
    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName },
            { label: 'Password', value: password }
        ]
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার আইডি অ্যাক্টিভেশন তথ্য',
        text: body.text,
        html: body.html
    });
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ sent: false, reason: 'METHOD_NOT_ALLOWED' });
    }

    const { type, ...payload } = req.body || {};

    try {
        let result;
        if (type === 'new_license') {
            result = await sendNewLicenseEmail(payload);
        } else if (type === 'new_lot') {
            result = await sendNewLotEmail(payload);
        } else if (type === 'password_changed') {
            result = await sendPasswordChangedEmail(payload);
        } else if (type === 'password_recovery') {
            result = await sendPasswordRecoveryEmail(payload);
        } else if (type === 'sold_id') {
            result = await sendSoldIdEmail(payload);
        } else if (type === 'custom' || type === 'system') {
            result = await sendSystemEmail(payload);
        } else {
            return res.status(400).json({ sent: false, reason: 'INVALID_EMAIL_TYPE' });
        }

        return res.status(result.sent ? 200 : 500).json(result);
    } catch (err) {
        return res.status(500).json({
            sent: false,
            reason: 'SERVER_ERROR',
            detail: err?.message || ''
        });
    }
}
