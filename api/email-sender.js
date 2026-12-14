import crypto from 'node:crypto';

const MAIL_FROM = (
    process.env.SIGMAPHD_MAIL_FROM ||
    'no-reply@sigmaphd.com'
).trim();

const MAIL_SENDER_NAME = (
    process.env.SIGMAPHD_MAIL_SENDER_NAME ||
    'Sigma PhD'
).trim();

const LOGIN_URL = (
    process.env.SIGMAPHD_LOGIN_URL ||
    process.env.LOGIN_URL ||
    'https://www.sigmaphd.com'
).trim();

const INTERNAL_MAIL_SECRET = (
    process.env.SIGMAPHD_MAIL_INTERNAL_SECRET ||
    process.env.INTERNAL_MAIL_SECRET ||
    ''
).trim();

const RATE_LIMIT_WINDOW_MS = Number(process.env.MAIL_RATE_LIMIT_WINDOW_MS) || 60_000;
const RATE_LIMIT_MAX_REQUESTS = Number(process.env.MAIL_RATE_LIMIT_MAX_REQUESTS) || 30;

const FETCH_TIMEOUT_MS = Number(process.env.MAIL_FETCH_TIMEOUT_MS) || 8000;

// ১. Primary: Brevo (Vercel Env: BREVO_API)
const BREVO_API_KEY = (
    process.env.BREVO_API ||
    process.env.BREVO_API_KEY ||
    ''
).trim();
const BREVO_DAILY_LIMIT = Number(process.env.BREVO_DAILY_LIMIT) || 300;

// ২. Fallback: Resend (Vercel Env: SIGMAPHD_MAIL_API_KEY)
const RESEND_API_KEY = (
    process.env.SIGMAPHD_MAIL_API_KEY ||
    process.env.RESEND_API_KEY ||
    ''
).trim();

const dailyUsage = {
    dateKey: '',
    brevoCount: 0
};

const rateLimitStore = new Map();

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

function timingSafeEqualString(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length === 0 || bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorizedRequest(req) {
    if (!INTERNAL_MAIL_SECRET) {
        return false;
    }
    const headerSecret = String(
        req.headers?.['x-internal-mail-secret'] ||
        req.headers?.['X-Internal-Mail-Secret'] ||
        ''
    ).trim();
    return timingSafeEqualString(headerSecret, INTERNAL_MAIL_SECRET);
}

function getClientKey(req) {
    const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(key) {
    const now = Date.now();
    const current = rateLimitStore.get(key);

    if (!current || now > current.resetAt) {
        rateLimitStore.set(key, {
            count: 1,
            resetAt: now + RATE_LIMIT_WINDOW_MS
        });
        return { allowed: true };
    }

    if (current.count >= RATE_LIMIT_MAX_REQUESTS) {
        return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000))
        };
    }

    current.count += 1;
    return { allowed: true };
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
    return String(
        payload.toEmail ||
        payload.to ||
        payload.email ||
        payload.buyerEmail ||
        payload.buyer_email ||
        ''
    ).trim();
}

function buildLoginBlock(loginUrl = LOGIN_URL) {
    if (!loginUrl || !/^https?:\/\//i.test(loginUrl)) {
        return { text: '', html: '' };
    }
    const safeUrl = escapeHtml(loginUrl);
    return {
        text: `\nলগইন লিংক: ${loginUrl}`,
        html: `<p style="margin:14px 0 6px 0;"><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:8px 14px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">লগইন করুন</a></p><p style="margin:4px 0 0 0;font-size:12px;color:#4b5563;">লিংক: ${safeUrl}</p>`
    };
}

function buildCredentialsTemplate({ headingText, introText, fields = [], loginUrl = LOGIN_URL }) {
    const plainLines = [];
    const htmlParts = [];

    if (introText) {
        plainLines.push(introText);
        htmlParts.push(`<p style="margin:0 0 10px 0;">${escapeHtml(introText)}</p>`);
    }

    if (headingText) {
        plainLines.push(headingText);
        htmlParts.push(`<p style="margin:0 0 10px 0;"><b>${escapeHtml(headingText)}</b></p>`);
    }

    const fieldHtmlLines = fields.map(
        ({ label, value }) =>
            `<div style="margin:6px 0;"><b>${escapeHtml(label)}:</b> <code style="padding:2px 6px;background:#f3f4f6;border-radius:4px;user-select:all;-webkit-user-select:all;">${escapeHtml(value ?? '')}</code></div>`
    );
    const fieldPlainLines = fields.map(
        ({ label, value }) => `${label}: ${value ?? ''}`
    );

    if (fieldPlainLines.length > 0) {
        plainLines.push(fieldPlainLines.join('\n'));
        htmlParts.push(`<div style="margin:10px 0;">${fieldHtmlLines.join('')}</div>`);
    }

    const loginBlock = buildLoginBlock(loginUrl);
    if (loginBlock.text) {
        plainLines.push(loginBlock.text);
        htmlParts.push(loginBlock.html);
    }

    return {
        text: plainLines.join('\n'),
        html: htmlParts.join('')
    };
}

// ধাপ ১: Brevo (BREVO_API)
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
            console.error('[email-sender] Brevo error:', res.status, rawText);
            return {
                ok: false,
                provider: 'brevo',
                reason: 'BREVO_ERROR',
                status: res.status
            };
        }

        dailyUsage.brevoCount += 1;
        return { ok: true, provider: 'brevo' };
    } catch (err) {
        console.error('[email-sender] Brevo network error:', err?.message || '');
        return {
            ok: false,
            provider: 'brevo',
            reason: 'BREVO_NETWORK_ERROR'
        };
    }
}

// ধাপ ২: Resend Fallback (SIGMAPHD_MAIL_API_KEY)
async function sendViaResend({ to, subject, text, html }) {
    if (!RESEND_API_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'resend', reason: 'RESEND_NOT_CONFIGURED' };
    }

    try {
        const fromAddr = `${getCleanSenderName()} <${MAIL_FROM}>`;
        const res = await fetchWithTimeout('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${RESEND_API_KEY}`
            },
            body: JSON.stringify({
                from: fromAddr,
                to: [to],
                subject,
                text,
                html
            })
        });

        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            console.error('[email-sender] Resend error:', res.status, detail);
            return {
                ok: false,
                provider: 'resend',
                reason: 'RESEND_ERROR',
                status: res.status
            };
        }

        return { ok: true, provider: 'resend' };
    } catch (err) {
        console.error('[email-sender] Resend network error:', err?.message || '');
        return {
            ok: false,
            provider: 'resend',
            reason: 'RESEND_NETWORK_ERROR'
        };
    }
}

export async function sendSystemEmail(payload = {}) {
    const cleanTo = resolveRecipient(payload);
    const { subject, text, html } = payload;

    if (!isValidEmail(cleanTo)) {
        return { sent: false, statusCode: 400, reason: 'INVALID_EMAIL' };
    }

    if (!MAIL_FROM) {
        return { sent: false, statusCode: 500, reason: 'MAIL_FROM_NOT_CONFIGURED' };
    }

    const cleanSubject = sanitizeSubject(subject) || 'Sigma PhD Notification';
    const safeText = String(text ?? '');
    const safeHtml = html != null ? String(html) : `<pre>${escapeHtml(safeText)}</pre>`;

    const finalText = `${safeText}\n\n---\nএটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।`;
    const finalHtml = `${safeHtml}<hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0;"><p style="font-size:12px;color:#6b7280;">এটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।</p>`;

    const errors = [];

    const brevoRes = await sendViaBrevo({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });
    if (brevoRes.ok) {
        return { sent: true, provider: brevoRes.provider };
    }
    errors.push(brevoRes);

    const resendRes = await sendViaResend({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });
    if (resendRes.ok) {
        return { sent: true, provider: resendRes.provider };
    }
    errors.push(resendRes);

    return {
        sent: false,
        statusCode: 502,
        reason: 'ALL_MAIL_PROVIDERS_FAILED',
        errors
    };
}

export async function sendNewLicenseEmail(payload = {}) {
    const { buyerName, buyer_name, userName, user_name, password } = payload;
    const name = buyerName || buyer_name;
    const uname = userName || user_name;
    const introText = name ? `স্বাগতম ${name}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: uname },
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
    const { lotId, lot_id, subAccounts = [] } = payload;
    if (!Array.isArray(subAccounts) || subAccounts.length === 0) {
        return { sent: false, statusCode: 400, reason: 'EMPTY_SUB_ACCOUNTS' };
    }

    const safeLotId = String(lotId ?? lot_id ?? '').trim();
    const plainList = subAccounts
        .map((acc, idx) => {
            const u = acc?.user_name ?? acc?.userName ?? '';
            const p = acc?.password ?? '';
            return `${idx + 1}. User Name: ${u} | Password: ${p}`;
        })
        .join('\n');

    const htmlList = subAccounts
        .map((acc, idx) => {
            const u = escapeHtml(acc?.user_name ?? acc?.userName ?? '');
            const p = escapeHtml(acc?.password ?? '');
            return `<li style="margin:4px 0;"><b>${idx + 1}.</b> User Name: <code style="padding:2px 6px;background:#f3f4f6;border-radius:4px;user-select:all;-webkit-user-select:all;">${u}</code> | Password: <code style="padding:2px 6px;background:#f3f4f6;border-radius:4px;user-select:all;-webkit-user-select:all;">${p}</code></li>`;
        })
        .join('');

    const loginBlock = buildLoginBlock();

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: `লট ক্রয় সফল — Lot ID: ${safeLotId}`,
        text: `Lot ID: ${safeLotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList}${loginBlock.text}`,
        html: `<p style="margin:0 0 10px 0;"><b>Lot ID:</b> ${escapeHtml(safeLotId)}</p><p style="margin:0 0 6px 0;"><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul style="padding-left:18px;margin:0 0 10px 0;">${htmlList}</ul>${loginBlock.html}`
    });
}

export async function sendPasswordChangedEmail(payload = {}) {
    const { newUserName, new_user_name, newPassword, new_password } = payload;
    const body = buildCredentialsTemplate({
        introText: 'আপনার অ্যাকাউন্ট আপডেট হয়েছে।',
        fields: [
            { label: 'New User Name', value: newUserName ?? new_user_name },
            { label: 'New Password', value: newPassword ?? new_password }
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
    const { userName, user_name, newPassword, new_password } = payload;
    const body = buildCredentialsTemplate({
        introText: 'আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে নতুন পাসওয়ার্ড সেট করা হয়েছে।',
        fields: [
            { label: 'User Name', value: userName ?? user_name },
            { label: 'New Password', value: newPassword ?? new_password }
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
    const { buyerName, buyer_name, userName, user_name, password } = payload;
    const name = buyerName || buyer_name;
    const uname = userName || user_name;
    const introText = name ? `স্বাগতম ${name}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: uname },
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

    if (!INTERNAL_MAIL_SECRET) {
        console.error('[email-sender] Missing INTERNAL_MAIL_SECRET configuration');
        return res.status(503).json({ sent: false, reason: 'AUTH_NOT_CONFIGURED' });
    }

    if (!isAuthorizedRequest(req)) {
        return res.status(401).json({ sent: false, reason: 'UNAUTHORIZED' });
    }

    const rate = checkRateLimit(getClientKey(req));
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        return res.status(429).json({
            sent: false,
            reason: 'RATE_LIMIT_EXCEEDED',
            retryAfterSec: rate.retryAfterSec
        });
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

        const { statusCode, ...body } = result;
        return res.status(result.sent ? 200 : (statusCode || 500)).json(body);
    } catch (err) {
        console.error('[email-sender] Server error:', err?.message || '');
        return res.status(500).json({
            sent: false,
            reason: 'SERVER_ERROR'
        });
    }
}
