const crypto = require('crypto');

const ADMIN_ROLES = new Set([
  'super_admin',
  'superadmin',
  'admin',
  'company_admin',
  'root',
  'owner',
]);

function normalizeRole(role) {
  return String(role || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// নতুন scrypt হ্যাশ জেনারেটর (accounts_master.password কলামে বসানোর জন্য)
function createScryptPassword(plainPassword, options = {}) {
  const plain = String(plainPassword ?? '');
  if (!plain) {
    throw new Error('Password cannot be empty');
  }

  const keyLen = options.keyLen || 64;
  const scryptParams = options.scryptParams || { N: 16384, r: 8, p: 1 };
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedHex = crypto.scryptSync(plain, salt, keyLen, scryptParams).toString('hex');

  return `scrypt:${salt}:${derivedHex}`;
}

// লগইনের সময় scrypt / SHA-256 / legacy fallback যাচাই
function verifyPasswordMatch(plainPassword, storedValue) {
  if (!plainPassword || !storedValue) return false;
  const plain = String(plainPassword);
  const stored = String(storedValue).trim();

  if (stored.startsWith('scrypt:')) {
    const parts = stored.split(':');

    // scrypt:<saltHex>:<hashHex>
    if (parts.length === 3) {
      const [, salt, hashHex] = parts;
      if (!salt || !hashHex) return false;
      const expected = Buffer.from(hashHex, 'hex');
      const derived = crypto.scryptSync(plain, salt, expected.length || 64);
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    }

    // scrypt:<N>:<r>:<p>:<saltHex>:<hashHex>
    if (parts.length === 6) {
      const [, nStr, rStr, pStr, salt, hashHex] = parts;
      const N = Number(nStr);
      const r = Number(rStr);
      const p = Number(pStr);
      if (!N || !r || !p || !salt || !hashHex) return false;
      const expected = Buffer.from(hashHex, 'hex');
      const derived = crypto.scryptSync(plain, salt, expected.length || 64, { N, r, p });
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    }

    return false;
  }

  if (/^[a-f0-9]{64}$/i.test(stored)) {
    const shaHex = crypto.createHash('sha256').update(plain).digest('hex');
    return timingSafeEqualStr(shaHex.toLowerCase(), stored.toLowerCase());
  }

  return timingSafeEqualStr(plain, stored);
}

module.exports = {
  ADMIN_ROLES,
  normalizeRole,
  createScryptPassword,
  verifyPasswordMatch,
};
