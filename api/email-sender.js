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

// ৩. Tertiary (Fallback 2): Resend (আপনার Vercel-এ SIGMAPHD_MAIL_API_KEY-তে Resend কি আছে)
const RESEND_API_KEY = (
    process.env.SIGMAPHD_MAIL_API_KEY ||
    process.env.SIGMAPHD_RESEND_API_KEY ||
    process.env.RESEND_API_KEY ||
    ''
).trim();
