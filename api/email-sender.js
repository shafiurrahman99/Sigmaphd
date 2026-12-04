const MAIL_API_URL = (process.env.MAIL_API_URL || 'https://api.brevo.com/v3/smtp/email').trim();
const MAIL_API_KEY = (process.env.MAIL_API_KEY || '').trim();
const MAIL_FROM = (process.env.MAIL_FROM || 'no-reply@example.com').trim();
const MAIL_SENDER_NAME = (process.env.MAIL_SENDER_NAME || 'Sigma PhD').trim();

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(email || '').trim());
}

async function sendSystemEmail({ to, subject, text, html }) {
    const cleanTo = String(to || '').trim();
    if (!isValidEmail(cleanTo)) {
        return { sent: false, reason: 'INVALID_EMAIL' };
    }
    if (!MAIL_API_URL || !MAIL_API_KEY) {
        return { sent: false, reason: 'MAIL_NOT_CONFIGURED' };
    }

    try {
        const payload = {
            sender: {
                name: MAIL_SENDER_NAME,
                email: MAIL_FROM
            },
            to: [
                { email: cleanTo }
            ],
            subject,
            textContent: text,
            htmlContent: html
        };

        const res = await fetch(MAIL_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'api-key': MAIL_API_KEY
            },
            body: JSON.stringify(payload)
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
 * ১. Buy New ID (পেমেন্ট গেটওয়ে সাকসেস হওয়ার পর -> User Name ও Password)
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
 * ২. Buy New Lot (পেমেন্ট গেটওয়ে সাকসেস হওয়ার পর -> ক্রয়কৃত সব Sub User Name ও Password)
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
 * ৩. Password Change Modal (আপডেট সফল হওয়ার পর -> নতুন User Name ও নতুন Password)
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
 * ৪. Sell New ID / Lot Item (সেল/অ্যাক্টিভেশন সফল হওয়ার পর -> বিক্রিত আইডির User Name ও Password)
 */
export async function sendSoldIdEmail({ toEmail, buyerName, userName, password }) {
    return sendSystemEmail({
        to: toEmail,
        subject: 'আপনার আইডি অ্যাক্টিভেশন তথ্য',
        text: `স্বাগতম ${buyerName || ''}।\nUser Name: ${userName}\nPassword: ${password}`,
        html: `<p>স্বাগতম <b>${buyerName || ''}</b>,</p><p><b>User Name:</b> ${userName}<br><b>Password:</b> ${password}</p>`
    });
}
