import crypto from 'node:crypto';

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

const LOGIN_URL = (
    process.env.SIGMAPHD_LOGIN_URL ||
    process.env.LOGIN_URL ||
    'https://www.sigmaphd.com'
).trim();

const ALLOWED_ACTION_HOSTS = (
    process.env.SIGMAPHD_ALLOWED_ACTION_HOSTS ||
    process.env.ALLOWED_ACTION_HOSTS ||
    ''
)
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

const INTERNAL_MAIL_SECRET = (
    process.env.SIGMAPHD_MAIL_SECRET ||
    process.env.INTERNAL_MAIL_SECRET ||
    ''
).trim();

const FETCH_TIMEOUT_MS = Number(process.env.MAIL_FETCH_TIMEOUT_MS) || 8000;

// Rate limit defaults: max 30 req/min per IP, max 10 emails/hour per recipient
const RATE_LIMIT_WINDOW_MS = Number(process.env.MAIL_IP_WINDOW_MS) || 60_000;
const RATE_LIMIT_MAX_PER_IP = Number(process.env.MAIL_MAX_PER_IP) || 30;
const RECIPIENT_WINDOW_MS = Number(process.env.MAIL_RECIPIENT_WINDOW_MS) || 3_600_000;
const RATE_LIMIT_MAX_PER_RECIPIENT = Number(process.env.MAIL_MAX_PER_RECIPIENT) || 10;

// 1. Primary: Brevo
const BREVO_API_KEY = (
    process.env.BREVO_API ||
    process.env.BREVO_API_KEY ||
    process.env.SIGMAPHD_BREVO_API_KEY ||
    ''
).trim();
const BREVO_DAILY_LIMIT = Number(process.env.BREVO_DAILY_LIMIT) || 350;

// 2. Fallback: Resend
const RESEND_API_KEY = (
    process.env.SIGMAPHD_MAIL_API_KEY ||
    process.env.SIGMAPHD_RESEND_API_KEY ||
    process.env.RESEND_API_KEY ||
    ''
).trim();

const dailyUsage = {
    dateKey: '',
    brevoCount: 0
};

const ipRateStore = new Map();
const recipientRateStore = new Map();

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

function getAllowedHosts() {
    if (ALLOWED_ACTION_HOSTS.length > 0) {
        return new Set(ALLOWED_ACTION_HOSTS);
    }
    const hosts = new Set();
    try {
        if (LOGIN_URL) {
            const parsed = new URL(LOGIN_URL);
            const h = parsed.hostname.toLowerCase();
            hosts.add(h);
            if (h.startsWith('www.')) hosts.add(h.slice(4));
            else hosts.add(`www.${h}`);
        }
    } catch {
        // Ignore malformed LOGIN_URL
    }
    return hosts;
}

function validateActionUrl(rawUrl) {
    const candidate = String(rawUrl || '').trim();
    if (!candidate) {
        return { ok: false, reason: 'MISSING_ACTION_URL' };
    }

    let parsed;
    try {
        parsed = new URL(candidate);
    } catch {
        return { ok: false, reason: 'INVALID_ACTION_URL' };
    }

    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1';

    if (protocol !== 'https:' && !(protocol === 'http:' && isLocalhost)) {
        return { ok: false, reason: 'INSECURE_ACTION_URL_PROTOCOL' };
    }

    const allowedHosts = getAllowedHosts();
    if (allowedHosts.size > 0 && !allowedHosts.has(hostname)) {
        return { ok: false, reason: 'UNTRUSTED_ACTION_URL_HOST' };
    }

    return { ok: true, url: parsed.toString() };
}

function fetchWithTimeout(url, options = {}) {
    return fetch(url, {
        ...options,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
}

function resolveRecipient(payload = {}) {
    return String(payload.toEmail || payload.to || payload.email || '').trim().toLowerCase();
}

function resolveActionUrl(payload = {}, keys = ['actionUrl', 'resetUrl', 'setupUrl']) {
    for (const key of keys) {
        if (typeof payload[key] === 'string' && payload[key].trim()) {
            return payload[key].trim();
        }
    }
    return '';
}

function extractProvidedSecret(req) {
    const headerKey = String(req.headers['x-internal-api-key'] || '').trim();
    if (headerKey) return headerKey;

    const authHeader = String(req.headers.authorization || '').trim();
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

function timingSafeEqualStr(a, b) {
    if (!a || !b) return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function authorizeRequest(req) {
    if (!INTERNAL_MAIL_SECRET) {
        return { ok: false, statusCode: 503, reason: 'MAIL_AUTH_NOT_CONFIGURED' };
    }
    const provided = extractProvidedSecret(req);
    if (!timingSafeEqualStr(provided, INTERNAL_MAIL_SECRET)) {
        return { ok: false, statusCode: 401, reason: 'UNAUTHORIZED' };
    }
    return { ok: true };
}

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim();
    }
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
        return realIp.trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

function pruneAndHit(store, key, windowMs, maxHits, now = Date.now()) {
    const existing = store.get(key) || [];
    const active = existing.filter((ts) => now - ts < windowMs);

    if (active.length >= maxHits) {
        store.set(key, active);
        const retryAfterSec = Math.max(1, Math.ceil((active[0] + windowMs - now) / 1000));
        return { allowed: false, retryAfterSec };
    }

    active.push(now);
    store.set(key, active);

    if (store.size > 5000) {
        for (const [k, timestamps] of store.entries()) {
            const valid = timestamps.filter((ts) => now - ts < windowMs);
            if (valid.length === 0) store.delete(k);
            else store.set(k, valid);
        }
    }

    return { allowed: true, retryAfterSec: 0 };
}

function checkIpRateLimit(req) {
    const ip = getClientIp(req);
    return pruneAndHit(ipRateStore, `ip:${ip}`, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_PER_IP);
}

function checkRecipientRateLimit(recipient) {
    if (!recipient) return { allowed: true, retryAfterSec: 0 };
    return pruneAndHit(
        recipientRateStore,
        `rcpt:${recipient}`,
        RECIPIENT_WINDOW_MS,
        RATE_LIMIT_MAX_PER_RECIPIENT
    );
}

function buildActionBlock({ actionUrl, buttonLabel = 'পাসওয়ার্ড সেট করুন', noteText = '' }) {
    const safeUrl = escapeHtml(actionUrl);
    const safeLabel = escapeHtml(buttonLabel);
    const safeNote = noteText
        ? `<p style="margin:6px 0 0 0;font-size:12px;color:#4b5563;">${escapeHtml(noteText)}</p>`
        : '';

    return {
        text: `\n${buttonLabel}: ${actionUrl}${noteText ? `\n${noteText}` : ''}`,
        html: `<p style="margin:14px 0 6px 0;"><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:9px 16px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${safeLabel}</a></p><p style="margin:4px 0 0 0;font-size:12px;color:#4b5563;">লিংক: ${safeUrl}</p>${safeNote}`
    };
}

function buildAccountLinkTemplate({
    headingText,
    introText,
    fields = [],
    actionUrl,
    buttonLabel,
    noteText
}) {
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

    const actionBlock = buildActionBlock({ actionUrl, buttonLabel, noteText });
    plainLines.push(actionBlock.text);
    htmlParts.push(actionBlock.html);

    return {
        text: plainLines.join('\n'),
        html: htmlParts.join('')
    };
}

// 1. Brevo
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
            console.error('[email-sender] Brevo API error', {
                status: res.status,
                detail: rawText
            });
            return {
                ok: false,
                provider: 'brevo',
                reason: res.status === 429 ? 'BREVO_RATE_LIMITED' : 'BREVO_ERROR',
                status: res.status
            };
        }

        dailyUsage.brevoCount += 1;
        return { ok: true, provider: 'brevo' };
    } catch (err) {
        console.error('[email-sender] Brevo network error', {
            message: err?.message || 'unknown'
        });
        return {
            ok: false,
            provider: 'brevo',
            reason: 'BREVO_NETWORK_ERROR'
        };
    }
}

// 2. Resend (Fallback)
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
            console.error('[email-sender] Resend API error', {
                status: res.status,
                detail
            });
            return {
                ok: false,
                provider: 'resend',
                reason: res.status === 429 ? 'RESEND_RATE_LIMITED' : 'RESEND_ERROR',
                status: res.status
            };
        }

        return { ok: true, provider: 'resend' };
    } catch (err) {
        console.error('[email-sender] Resend network error', {
            message: err?.message || 'unknown'
        });
        return {
            ok: false,
            provider: 'resend',
            reason: 'RESEND_NETWORK_ERROR'
        };
    }
}

export async function sendSystemEmail({ to, subject, text, html }) {
    const cleanTo = String(to || '').trim().toLowerCase();
    if (!isValidEmail(cleanTo)) {
        return { sent: false, statusCode: 400, reason: 'INVALID_EMAIL' };
    }

    if (!MAIL_FROM) {
        return { sent: false, statusCode: 500, reason: 'MAIL_FROM_NOT_CONFIGURED' };
    }

    const rcptLimit = checkRecipientRateLimit(cleanTo);
    if (!rcptLimit.allowed) {
        return {
            sent: false,
            statusCode: 429,
            reason: 'RECIPIENT_RATE_LIMIT_EXCEEDED',
            retryAfterSec: rcptLimit.retryAfterSec
        };
    }

    const cleanSubject = sanitizeSubject(subject) || 'Sigma PhD Notification';
    const safeText = String(text ?? '');
    const safeHtml = html != null ? String(html) : `<pre>${escapeHtml(safeText)}</pre>`;

    const finalText = `${safeText}\n\n---\nএটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।`;
    const finalHtml = `${safeHtml}<hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0;"><p style="font-size:12px;color:#6b7280;">এটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।</p>`;

    const providerSummary = [];

    const brevoRes = await sendViaBrevo({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });
    if (brevoRes.ok) {
        return { sent: true, provider: brevoRes.provider };
    }
    providerSummary.push({ provider: brevoRes.provider, reason: brevoRes.reason });

    const resendRes = await sendViaResend({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });
    if (resendRes.ok) {
        return { sent: true, provider: resendRes.provider };
    }
    providerSummary.push({ provider: resendRes.provider, reason: resendRes.reason });

    return {
        sent: false,
        statusCode: 502,
        reason: 'ALL_MAIL_PROVIDERS_FAILED',
        providers: providerSummary
    };
}

export async function sendNewLicenseEmail(payload = {}) {
    const { buyerName, userName } = payload;
    const urlCheck = validateActionUrl(
        resolveActionUrl(payload, ['actionUrl', 'setupUrl', 'resetUrl'])
    );
    if (!urlCheck.ok) {
        return { sent: false, statusCode: 400, reason: urlCheck.reason };
    }

    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildAccountLinkTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName }
        ],
        actionUrl: urlCheck.url,
        buttonLabel: 'পাসওয়ার্ড সেট করুন',
        noteText: 'নিরাপত্তার স্বার্থে ইমেইলে পাসওয়ার্ড পাঠানো হয় না। লিংকটি সীমিত সময়ের জন্য সক্রিয়।'
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার নতুন আইডি ও পাসওয়ার্ড সেটআপ লিংক',
        text: body.text,
        html: body.html
    });
}

export async function sendNewLotEmail(payload = {}) {
    const { lotId, subAccounts = [] } = payload;
    if (!Array.isArray(subAccounts) || subAccounts.length === 0) {
        return { sent: false, statusCode: 400, reason: 'EMPTY_SUB_ACCOUNTS' };
    }

    const lotUrlCheck = validateActionUrl(
        resolveActionUrl(payload, ['actionUrl', 'setupUrl', 'lotUrl', 'resetUrl'])
    );
    if (!lotUrlCheck.ok) {
        return { sent: false, statusCode: 400, reason: lotUrlCheck.reason };
    }

    const safeLotId = String(lotId ?? '').trim();
    const plainList = [];
    const htmlList = [];

    for (let idx = 0; idx < subAccounts.length; idx += 1) {
        const acc = subAccounts[idx] || {};
        const u = String(acc.user_name ?? '').trim();
        const rawSubUrl = acc.setupUrl || acc.actionUrl || acc.resetUrl || '';

        let subLinkText = '';
        let subLinkHtml = '';
        if (rawSubUrl) {
            const subCheck = validateActionUrl(rawSubUrl);
            if (!subCheck.ok) {
                return { sent: false, statusCode: 400, reason: subCheck.reason };
            }
            subLinkText = ` | Setup Link: ${subCheck.url}`;
            subLinkHtml = ` | <a href="${escapeHtml(subCheck.url)}" target="_blank" rel="noopener noreferrer">পাসওয়ার্ড সেট করুন</a>`;
        }

        plainList.push(`${idx + 1}. User Name: ${u}${subLinkText}`);
        htmlList.push(
            `<li style="margin:4px 0;"><b>${idx + 1}.</b> User Name: <code style="padding:2px 6px;background:#f3f4f6;border-radius:4px;user-select:all;-webkit-user-select:all;">${escapeHtml(u)}</code>${subLinkHtml}</li>`
        );
    }

    const actionBlock = buildActionBlock({
        actionUrl: lotUrlCheck.url,
        buttonLabel: 'লট অ্যাকাউন্ট সেটআপ ও পাসওয়ার্ড নির্ধারণ করুন',
        noteText: 'নিরাপত্তার স্বার্থে পাসওয়ার্ড ইমেইলে পাঠানো হয় না।'
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: `লট ক্রয় সফল — Lot ID: ${safeLotId}`,
        text: `Lot ID: ${safeLotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList.join('\n')}${actionBlock.text}`,
        html: `<p style="margin:0 0 10px 0;"><b>Lot ID:</b> ${escapeHtml(safeLotId)}</p><p style="margin:0 0 6px 0;"><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul style="padding-left:18px;margin:0 0 10px 0;">${htmlList.join('')}</ul>${actionBlock.html}`
    });
}

export async function sendPasswordChangedEmail(payload = {}) {
    const { newUserName } = payload;
    const urlCheck = validateActionUrl(
        resolveActionUrl(payload, ['actionUrl', 'resetUrl', 'setupUrl'])
    );
    if (!urlCheck.ok) {
        return { sent: false, statusCode: 400, reason: urlCheck.reason };
    }

    const body = buildAccountLinkTemplate({
        introText: 'আপনার অ্যাকাউন্ট তথ্য আপডেট হয়েছে।',
        fields: [
            { label: 'New User Name', value: newUserName }
        ],
        actionUrl: urlCheck.url,
        buttonLabel: 'নতুন পাসওয়ার্ড সেট / যাচাই করুন',
        noteText: 'এই পরিবর্তনটি আপনি না করে থাকলে অবিলম্বে সাপোর্টে যোগাযোগ করুন।'
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার অ্যাকাউন্ট আপডেট ও পাসওয়ার্ড সেটআপ লিংক',
        text: body.text,
        html: body.html
    });
}

export async function sendPasswordRecoveryEmail(payload = {}) {
    const { userName } = payload;
    const urlCheck = validateActionUrl(
        resolveActionUrl(payload, ['resetUrl', 'actionUrl', 'setupUrl'])
    );
    if (!urlCheck.ok) {
        return { sent: false, statusCode: 400, reason: urlCheck.reason };
    }

    const body = buildAccountLinkTemplate({
        introText: 'আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে একটি সুরক্ষিত রিসেট লিংক তৈরি করা হয়েছে।',
        fields: [
            { label: 'User Name', value: userName }
        ],
        actionUrl: urlCheck.url,
        buttonLabel: 'নতুন পাসওয়ার্ড রিসেট করুন',
        noteText: 'লিংকটি এককালীন এবং সীমিত সময়ের জন্য বৈধ। অনুরোধ না করে থাকলে ইমেইলটি উপেক্ষা করুন।'
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার অ্যাকাউন্টের পাসওয়ার্ড রিসেট লিংক',
        text: body.text,
        html: body.html
    });
}

export async function sendSoldIdEmail(payload = {}) {
    const { buyerName, userName } = payload;
    const urlCheck = validateActionUrl(
        resolveActionUrl(payload, ['actionUrl', 'activationUrl', 'setupUrl', 'resetUrl'])
    );
    if (!urlCheck.ok) {
        return { sent: false, statusCode: 400, reason: urlCheck.reason };
    }

    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildAccountLinkTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName }
        ],
        actionUrl: urlCheck.url,
        buttonLabel: 'আইডি অ্যাক্টিভেট ও পাসওয়ার্ড সেট করুন',
        noteText: 'নিরাপত্তার স্বার্থে পাসওয়ার্ড ইমেইলে পাঠানো হয় না।'
    });

    return sendSystemEmail({
        to: resolveRecipient(payload),
        subject: 'আপনার আইডি অ্যাক্টিভেশন লিংক',
        text: body.text,
        html: body.html
    });
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ sent: false, reason: 'METHOD_NOT_ALLOWED' });
    }

    const auth = authorizeRequest(req);
    if (!auth.ok) {
        return res.status(auth.statusCode).json({ sent: false, reason: auth.reason });
    }

    const ipLimit = checkIpRateLimit(req);
    if (!ipLimit.allowed) {
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        return res.status(429).json({
            sent: false,
            reason: 'IP_RATE_LIMIT_EXCEEDED',
            retryAfterSec: ipLimit.retryAfterSec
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

        if (result.retryAfterSec) {
            res.setHeader('Retry-After', String(result.retryAfterSec));
        }

        const { statusCode, ...body } = result;
        return res.status(result.sent ? 200 : (statusCode || 500)).json(body);
    } catch (err) {
        console.error('[email-sender] Unhandled handler error', {
            message: err?.message || 'unknown'
        });
        return res.status(500).json({
            sent: false,
            reason: 'SERVER_ERROR'
        });
    }
}
