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

// ১. Primary: Brevo (দৈনিক ৩৫০ লিমিট)
const BREVO_API_KEY = (
    process.env.BREVO_API ||
    process.env.BREVO_API_KEY ||
    process.env.SIGMAPHD_BREVO_API_KEY ||
    ''
).trim();
const BREVO_DAILY_LIMIT = Number(process.env.BREVO_DAILY_LIMIT) || 350;

// ২. Secondary (Fallback 1): Mailjet (দৈনিক ২০০ লিমিট)
const MAILJET_API_KEY = (
    process.env.SIGMAPHD_MAILJET_API_KEY ||
    process.env.MAILJET_API_KEY ||
    ''
).trim();
const MAILJET_SECRET_KEY = (
    process.env.SIGMAPHD_MAILJET_SECRET_KEY ||
    process.env.MAILJET_SECRET_KEY ||
    ''
).trim();
const MAILJET_DAILY_LIMIT = Number(process.env.MAILJET_DAILY_LIMIT) || 200;

// ৩. Tertiary (Fallback 2): Resend
const RESEND_API_KEY = (
    process.env.SIGMAPHD_RESEND_API_KEY ||
    process.env.RESEND_API_KEY ||
    ''
).trim();

// দৈনিক ব্যবহার ট্র্যাকার (Brevo ও Mailjet)
const dailyUsage = {
    dateKey: '',
    brevoCount: 0,
    mailjetCount: 0
};

function getTodayKey() {
    return new Date().toISOString().slice(0, 10);
}

function syncUsageDate() {
    const today = getTodayKey();
    if (dailyUsage.dateKey !== today) {
        dailyUsage.dateKey = today;
        dailyUsage.brevoCount = 0;
        dailyUsage.mailjetCount = 0;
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

// ধাপ ১: Brevo (Primary - Daily 350)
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

// ধাপ ২: Mailjet (Fallback 1 - Daily 200)
async function sendViaMailjet({ to, subject, text, html }) {
    if (!MAILJET_API_KEY || !MAILJET_SECRET_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'mailjet', reason: 'MAILJET_NOT_CONFIGURED' };
    }

    syncUsageDate();
    if (dailyUsage.mailjetCount >= MAILJET_DAILY_LIMIT) {
        return { ok: false, provider: 'mailjet', reason: 'MAILJET_DAILY_LIMIT_REACHED' };
    }

    try {
        const auth = Buffer.from(`${MAILJET_API_KEY}:${MAILJET_SECRET_KEY}`).toString('base64');
        const res = await fetchWithTimeout('https://api.mailjet.com/v3.1/send', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Basic ${auth}`
            },
            body: JSON.stringify({
                Messages: [
                    {
                        From: {
                            Email: MAIL_FROM,
                            Name: getCleanSenderName()
                        },
                        To: [{ Email: to }],
                        Subject: subject,
                        TextPart: text,
                        HTMLPart: html
                    }
                ]
            })
        });

        const rawText = await res.text().catch(() => '');
        if (!res.ok) {
            if (res.status === 429) {
                dailyUsage.mailjetCount = MAILJET_DAILY_LIMIT;
            }
            return {
                ok: false,
                provider: 'mailjet',
                reason: 'MAILJET_ERROR',
                status: res.status,
                detail: rawText
            };
        }

        let parsed = null;
        try {
            parsed = rawText ? JSON.parse(rawText) : null;
        } catch {
            parsed = null;
        }

        const msgStatus = parsed?.Messages?.[0]?.Status;
        if (msgStatus && msgStatus !== 'success') {
            return {
                ok: false,
                provider: 'mailjet',
                reason: 'MAILJET_MESSAGE_FAILED',
                detail: JSON.stringify(parsed.Messages[0].Errors || parsed.Messages[0])
            };
        }

        dailyUsage.mailjetCount += 1;
        return { ok: true, provider: 'mailjet' };
    } catch (err) {
        return {
            ok: false,
            provider: 'mailjet',
            reason: 'MAILJET_NETWORK_ERROR',
            detail: err?.message || ''
        };
    }
}

// ধাপ ৩: Resend (Fallback 2)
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
            return {
                ok: false,
                provider: 'resend',
                reason: 'RESEND_ERROR',
                status: res.status,
                detail
            };
        }

        return { ok: true, provider: 'resend' };
    } catch (err) {
        return {
            ok: false,
            provider: 'resend',
            reason: 'RESEND_NETWORK_ERROR',
            detail: err?.message || ''
        };
    }
}

async function sendSystemEmail({ to, subject, text, html }) {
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

    const errors = [];

    // ১. Brevo (১ম প্রায়োরিটি - দৈনিক ৩৫০)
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

    // ২. Mailjet (২য় প্রায়োরিটি / ফলব্যাক ১ - দৈনিক ২০০)
    const mailjetRes = await sendViaMailjet({
        to: cleanTo,
        subject: cleanSubject,
        text: finalText,
        html: finalHtml
    });
    if (mailjetRes.ok) {
        return { sent: true, provider: mailjetRes.provider };
    }
    errors.push(mailjetRes);

    // ৩. Resend (৩য় প্রায়োরিটি / ফলব্যাক ২)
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
        reason: 'ALL_MAIL_PROVIDERS_FAILED',
        errors
    };
}

/**
 * ১. register_new_license (Buy New ID / License) -> User Name ও Password
 */
export async function sendNewLicenseEmail({ toEmail, buyerName, userName, password }) {
    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName },
            { label: 'Password', value: password }
        ]
    });

    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার নতুন আইডি ও পাসওয়ার্ড',
        text: body.text,
        html: body.html
    });
}

/**
 * ২. buy_lot (Buy New Lot) -> ক্রয়কৃত সব Sub User Name ও Password
 */
export async function sendNewLotEmail({ toEmail, lotId, subAccounts = [] }) {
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
        to: toEmail,
        subject: `লট ক্রয় সফল — Lot ID: ${safeLotId}`,
        text: `Lot ID: ${safeLotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList}`,
        html: `<p><b>Lot ID:</b> ${escapeHtml(safeLotId)}</p><p><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul>${htmlList}</ul>`
    });
}

/**
 * ৩. user_password_change (Password Change Modal) -> নতুন User Name ও নতুন Password
 */
export async function sendPasswordChangedEmail({ toEmail, newUserName, newPassword }) {
    const body = buildCredentialsTemplate({
        introText: 'আপনার অ্যাকাউন্ট আপডেট হয়েছে।',
        fields: [
            { label: 'New User Name', value: newUserName },
            { label: 'New Password', value: newPassword }
        ]
    });

    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার নতুন ইউজারনেম ও পাসওয়ার্ড আপডেট হয়েছে',
        text: body.text,
        html: body.html
    });
}

/**
 * ৪. recover_password (Forget Password Modal) -> রিসেট হওয়া নতুন User Name ও নতুন Password
 */
export async function sendPasswordRecoveryEmail({ toEmail, userName, newPassword }) {
    const body = buildCredentialsTemplate({
        introText: 'আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে নতুন পাসওয়ার্ড সেট করা হয়েছে।',
        fields: [
            { label: 'User Name', value: userName },
            { label: 'New Password', value: newPassword }
        ]
    });

    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার অ্যাকাউন্টের নতুন পাসওয়ার্ড রিসেট হয়েছে',
        text: body.text,
        html: body.html
    });
}

/**
 * ৫. process_id_sale_cashback (Sell New ID / Lot Item) -> বিক্রিত/অ্যাক্টিভেটেড আইডির User Name ও Password
 */
export async function sendSoldIdEmail({ toEmail, buyerName, userName, password }) {
    const introText = buyerName ? `স্বাগতম ${buyerName}।` : 'স্বাগতম।';
    const body = buildCredentialsTemplate({
        introText,
        fields: [
            { label: 'User Name', value: userName },
            { label: 'Password', value: password }
        ]
    });

    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার আইডি অ্যাক্টিভেশন তথ্য',
        text: body.text,
        html: body.html
    });
}
