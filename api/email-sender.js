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

// ১. Primary: Brevo (দৈনিক ৩০০ লিমিট)
const BREVO_API_KEY = (
    process.env.SIGMAPHD_BREVO_API_KEY ||
    process.env.BREVO_API_KEY ||
    ''
).trim();
const BREVO_DAILY_LIMIT = Number(process.env.BREVO_DAILY_LIMIT || 300);

// ২. Secondary: Mailjet (দৈনিক ২০০ লিমিট)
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
const MAILJET_DAILY_LIMIT = Number(process.env.MAILJET_DAILY_LIMIT || 200);

// ৩. Tertiary (Third Fallback): Resend
const RESEND_API_KEY = (
    process.env.SIGMAPHD_MAIL_API_KEY ||
    process.env.MAIL_API_KEY ||
    process.env.RESEND_API_KEY ||
    ''
).trim();

// দৈনিক ব্যবহার ট্র্যাকার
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

// ধাপ ১: Brevo
async function sendViaBrevo({ to, subject, text, html }) {
    if (!BREVO_API_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'brevo', reason: 'BREVO_NOT_CONFIGURED' };
    }

    syncUsageDate();
    if (dailyUsage.brevoCount >= BREVO_DAILY_LIMIT) {
        return { ok: false, provider: 'brevo', reason: 'BREVO_DAILY_LIMIT_REACHED' };
    }

    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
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

    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return { ok: false, provider: 'brevo', reason: 'BREVO_ERROR', status: res.status, detail };
    }

    dailyUsage.brevoCount += 1;
    return { ok: true, provider: 'brevo' };
}

// ধাপ ২: Mailjet
async function sendViaMailjet({ to, subject, text, html }) {
    if (!MAILJET_API_KEY || !MAILJET_SECRET_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'mailjet', reason: 'MAILJET_NOT_CONFIGURED' };
    }

    syncUsageDate();
    if (dailyUsage.mailjetCount >= MAILJET_DAILY_LIMIT) {
        return { ok: false, provider: 'mailjet', reason: 'MAILJET_DAILY_LIMIT_REACHED' };
    }

    const auth = Buffer.from(`${MAILJET_API_KEY}:${MAILJET_SECRET_KEY}`).toString('base64');
    const res = await fetch('https://api.mailjet.com/v3.1/send', {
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

    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return { ok: false, provider: 'mailjet', reason: 'MAILJET_ERROR', status: res.status, detail };
    }

    dailyUsage.mailjetCount += 1;
    return { ok: true, provider: 'mailjet' };
}

// ধাপ ৩: Resend
async function sendViaResend({ to, subject, text, html }) {
    if (!RESEND_API_KEY || !MAIL_FROM) {
        return { ok: false, provider: 'resend', reason: 'RESEND_NOT_CONFIGURED' };
    }

    const fromAddr = `${getCleanSenderName()} <${MAIL_FROM}>`;
    const res = await fetch('https://api.resend.com/emails', {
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
        return { ok: false, provider: 'resend', reason: 'RESEND_ERROR', status: res.status, detail };
    }

    return { ok: true, provider: 'resend' };
}

async function sendSystemEmail({ to, subject, text, html }) {
    const cleanTo = String(to || '').trim();
    if (!isValidEmail(cleanTo)) {
        return { sent: false, reason: 'INVALID_EMAIL' };
    }

    if (!MAIL_FROM) {
        return { sent: false, reason: 'MAIL_FROM_NOT_CONFIGURED' };
    }

    const finalText = `${text}\n\n---\nএটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।`;
    const finalHtml = `${html}<hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0;"><p style="font-size:12px;color:#6b7280;">এটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।</p>`;

    const errors = [];

    try {
        // ১. Brevo (৩০০/দিন)
        const brevoRes = await sendViaBrevo({ to: cleanTo, subject, text: finalText, html: finalHtml });
        if (brevoRes.ok) {
            return { sent: true, provider: brevoRes.provider };
        }
        errors.push(brevoRes);

        // ২. Mailjet (২০০/দিন)
        const mailjetRes = await sendViaMailjet({ to: cleanTo, subject, text: finalText, html: finalHtml });
        if (mailjetRes.ok) {
            return { sent: true, provider: mailjetRes.provider };
        }
        errors.push(mailjetRes);

        // ৩. Resend
        const resendRes = await sendViaResend({ to: cleanTo, subject, text: finalText, html: finalHtml });
        if (resendRes.ok) {
            return { sent: true, provider: resendRes.provider };
        }
        errors.push(resendRes);

        return {
            sent: false,
            reason: 'ALL_MAIL_PROVIDERS_FAILED',
            errors
        };
    } catch (err) {
        return {
            sent: false,
            reason: 'MAIL_NETWORK_ERROR',
            detail: err?.message || '',
            errors
        };
    }
}

/**
 * ১. register_new_license (Buy New ID / License) -> User Name ও Password
 */
export async function sendNewLicenseEmail({ toEmail, buyerName, userName, password }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার নতুন আইডি ও পাসওয়ার্ড',
        text: `স্বাগতম ${buyerName || ''}।\nUser Name: ${userName}\nPassword: ${password}`,
        html: `<p>স্বাগতম <b>${escapeHtml(buyerName || '')}</b>,</p><p><b>User Name:</b> <code>${escapeHtml(userName)}</code><br><b>Password:</b> <code>${escapeHtml(password)}</code></p>`
    });
}

/**
 * ২. buy_lot (Buy New Lot) -> ক্রয়কৃত সব Sub User Name ও Password
 */
export async function sendNewLotEmail({ toEmail, lotId, subAccounts = [] }) {
    if (!Array.isArray(subAccounts) || subAccounts.length === 0) {
        return { sent: false, reason: 'EMPTY_SUB_ACCOUNTS' };
    }

    const plainList = subAccounts
        .map((acc, idx) => `${idx + 1}. User Name: ${acc.user_name} | Password: ${acc.password}`)
        .join('\n');

    const htmlList = subAccounts
        .map((acc, idx) => `<li><b>${idx + 1}.</b> User Name: <code>${escapeHtml(acc.user_name)}</code> | Password: <code>${escapeHtml(acc.password)}</code></li>`)
        .join('');

    return sendSystemEmail({
        to: toEmail,
        subject: `লট ক্রয় সফল — Lot ID: ${lotId}`,
        text: `Lot ID: ${lotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList}`,
        html: `<p><b>Lot ID:</b> ${escapeHtml(lotId)}</p><p><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul>${htmlList}</ul>`
    });
}

/**
 * ৩. user_password_change (Password Change Modal) -> নতুন User Name ও নতুন Password
 */
export async function sendPasswordChangedEmail({ toEmail, newUserName, newPassword }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার নতুন ইউজারনেম ও পাসওয়ার্ড আপডেট হয়েছে',
        text: `আপনার অ্যাকাউন্ট আপডেট হয়েছে।\nNew User Name: ${newUserName}\nNew Password: ${newPassword}`,
        html: `<p>আপনার অ্যাকাউন্ট আপডেট হয়েছে।</p><p><b>New User Name:</b> <code>${escapeHtml(newUserName)}</code><br><b>New Password:</b> <code>${escapeHtml(newPassword)}</code></p>`
    });
}

/**
 * ৪. recover_password (Forget Password Modal) -> রিসেট হওয়া নতুন User Name ও নতুন Password
 */
export async function sendPasswordRecoveryEmail({ toEmail, userName, newPassword }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার অ্যাকাউন্টের নতুন পাসওয়ার্ড রিসেট হয়েছে',
        text: `আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে নতুন পাসওয়ার্ড সেট করা হয়েছে।\nUser Name: ${userName}\nNew Password: ${newPassword}`,
        html: `<p>আপনার পাসওয়ার্ড রিকভারি অনুরোধের প্রেক্ষিতে নতুন পাসওয়ার্ড সেট করা হয়েছে।</p><p><b>User Name:</b> <code>${escapeHtml(userName)}</code><br><b>New Password:</b> <code>${escapeHtml(newPassword)}</code></p>`
    });
}

/**
 * ৫. process_id_sale_cashback (Sell New ID / Lot Item) -> বিক্রিত/অ্যাক্টিভেটেড আইডির User Name ও Password
 */
export async function sendSoldIdEmail({ toEmail, buyerName, userName, password }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার আইডি অ্যাক্টিভেশন তথ্য',
        text: `স্বাগতম ${buyerName || ''}।\nUser Name: ${userName}\nPassword: ${password}`,
        html: `<p>স্বাগতম <b>${escapeHtml(buyerName || '')}</b>,</p><p><b>User Name:</b> <code>${escapeHtml(userName)}</code><br><b>Password:</b> <code>${escapeHtml(password)}</code></p>`
    });
}
