const MAIL_API_URL = (process.env.MAIL_API_URL || 'https://api.resend.com/emails').trim();
const MAIL_API_KEY = (
    process.env.MAIL_API_KEY ||
    process.env.RESEND_API_KEY ||
    'Re_Pwr8Kp3X_AD8sgZ26ngvnjHxBHK4B3kyA'
).trim();
const MAIL_FROM = (process.env.MAIL_FROM || 'no-reply@sigmaphd.example.com').trim();
const MAIL_SENDER_NAME = (process.env.MAIL_SENDER_NAME || 'Sigma PhD').trim();

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(email || '').trim());
}

function formatFromAddress() {
    if (!MAIL_FROM) return '';
    if (!MAIL_SENDER_NAME) return MAIL_FROM;
    const safeName = MAIL_SENDER_NAME.replace(/"/g, '').trim();
    return safeName ? `${safeName} <${MAIL_FROM}>` : MAIL_FROM;
}

async function sendSystemEmail({ to, subject, text, html }) {
    const cleanTo = String(to || '').trim();
    if (!isValidEmail(cleanTo)) {
        return { sent: false, reason: 'INVALID_EMAIL' };
    }

    const fromAddr = formatFromAddress();
    if (!MAIL_API_URL || !MAIL_API_KEY || !fromAddr) {
        return { sent: false, reason: 'MAIL_NOT_CONFIGURED' };
    }

    const finalText = `${text}\n\n---\nএটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।`;
    const finalHtml = `${html}<hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0;"><p style="font-size:12px;color:#6b7280;">এটি একটি স্বয়ংক্রিয় সিস্টেম ইমেইল। অনুগ্রহ করে এই ইমেইলে রিপ্লাই করবেন না।</p>`;

    try {
        const res = await fetch(MAIL_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${MAIL_API_KEY}`
            },
            body: JSON.stringify({
                from: fromAddr,
                to: [cleanTo],
                subject,
                text: finalText,
                html: finalHtml
            })
        });

        if (!res.ok) {
            return { sent: false, reason: 'MAIL_PROVIDER_ERROR' };
        }
        return { sent: true };
    } catch (_) {
        return { sent: false, reason: 'MAIL_NETWORK_ERROR' };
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
        html: `<p>স্বাগতম <b>${buyerName || ''}</b>,</p><p><b>User Name:</b> ${userName}<br><b>Password:</b> ${password}</p>`
    });
}

/**
 * ২. buy_lot (Buy New Lot) -> ক্রয়কৃত সব Sub User Name ও Password
 */
export async function sendNewLotEmail({ toEmail, lotId, subAccounts = [] }) {
    const plainList = subAccounts
        .map((acc, idx) => `${idx + 1}. User Name: ${acc.user_name} | Password: ${acc.password}`)
        .join('\n');

    const htmlList = subAccounts
        .map((acc, idx) => `<li><b>${idx + 1}.</b> User Name: <code>${acc.user_name}</code> | Password: <code>${acc.password}</code></li>`)
        .join('');

    return sendSystemEmail({
        to: toEmail,
        subject: `লট ক্রয় সফল — Lot ID: ${lotId}`,
        text: `Lot ID: ${lotId}\n\nক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:\n${plainList}`,
        html: `<p><b>Lot ID:</b> ${lotId}</p><p><b>ক্রয়কৃত সাব-অ্যাকাউন্টসমূহ:</b></p><ul>${htmlList}</ul>`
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
        html: `<p>আপনার অ্যাকাউন্ট আপডেট হয়েছে।</p><p><b>New User Name:</b> ${newUserName}<br><b>New Password:</b> ${newPassword}</p>`
    });
}

/**
 * ৪. process_id_sale_cashback (Sell New ID / Lot Item) -> বিক্রিত/অ্যাক্টিভেটেড আইডির User Name ও Password
 */
export async function sendSoldIdEmail({ toEmail, buyerName, userName, password }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার আইডি অ্যাক্টিভেশন তথ্য',
        text: `স্বাগতম ${buyerName || ''}।\nUser Name: ${userName}\nPassword: ${password}`,
        html: `<p>স্বাগতম <b>${buyerName || ''}</b>,</p><p><b>User Name:</b> ${userName}<br><b>Password:</b> ${password}</p>`
    });
}
