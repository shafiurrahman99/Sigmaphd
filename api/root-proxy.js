import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { sendNewLicenseEmail, sendNewLotEmail } from './email-sender.js';

function verifyPassword(plainPassword, storedHash) {
    const plain = String(plainPassword ?? '');
    const stored = String(storedHash ?? '');
    if (!plain || !stored) return false;

    if (stored.startsWith('scrypt:')) {
        const parts = stored.split(':');
        if (parts.length !== 3) return false;
        const [, salt, hex] = parts;
        const derived = crypto.scryptSync(plain, salt, 64);
        const expected = Buffer.from(hex, 'hex');
        if (derived.length !== expected.length) return false;
        return crypto.timingSafeEqual(derived, expected);
    }

    const a = Buffer.from(plain);
    const b = Buffer.from(stored);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signSessionToken(payloadObj) {
    const exp = Date.now() + 24 * 60 * 60 * 1000;
    const data = Buffer.from(JSON.stringify({ ...payloadObj, iat: Date.now(), exp })).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
}
