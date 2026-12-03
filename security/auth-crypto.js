/**
 * security/auth-crypto.js — password hashing and signed tokens.
 *
 * Standalone APEX Accounts adapter primitives:
 *   - passwords: scrypt with per-user salt (node:crypto, no dependencies),
 *   - session tokens: compact HMAC-SHA256 tokens (JWT-compatible shape:
 *     base64url(header).base64url(payload).base64url(signature)),
 *   - API keys: random, stored only as SHA-256 hashes with a visible prefix,
 *   - runtime access tokens: short lived tokens scoped to one package/app.
 *
 * When APEX Accounts is configured, tokens issued there are verified with the
 * shared secret or public keys from APEX_ACCOUNTS_JWKS_URL; this module is the
 * fallback identity provider for standalone deployments.
 */
import crypto from 'node:crypto';
import { timingSafeEqual } from '../formats/binary.js';

export const API_KEY_PREFIX = 'apex_pk_';

/** @param {string} password */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return { salt: salt.toString('base64'), hash: derived.toString('base64'), algorithm: 'scrypt-n16384' };
}

/**
 * @param {string} password
 * @param {{ salt: string, hash: string }} stored
 */
export function verifyPassword(password, stored) {
  if (!stored?.salt || !stored?.hash) return false;
  const derived = crypto.scryptSync(password, Buffer.from(stored.salt, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(derived, Buffer.from(stored.hash, 'base64'));
}

/** @param {number} bytes */
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** @param {string} secret */
function key(secret) {
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * @param {Record<string, unknown>} payload
 * @param {{ secret: string, expiresInSeconds?: number }} opts
 */
export function signToken(payload, opts) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + (opts.expiresInSeconds ?? 86400) };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedBody = Buffer.from(JSON.stringify(body)).toString('base64url');
  const signature = crypto.createHmac('sha256', key(opts.secret)).update(`${encodedHeader}.${encodedBody}`).digest('base64url');
  return `${encodedHeader}.${encodedBody}.${signature}`;
}

/**
 * @param {string} token
 * @param {string} secret
 * @returns {{ valid: boolean, payload?: Record<string, any>, reason?: string }}
 */
export function verifyToken(token, secret) {
  if (typeof token !== 'string') return { valid: false, reason: 'TOKEN_MALFORMED' };
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, reason: 'TOKEN_MALFORMED' };
  const [encodedHeader, encodedBody, signature] = parts;
  const expected = crypto.createHmac('sha256', key(secret)).update(`${encodedHeader}.${encodedBody}`).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { valid: false, reason: 'TOKEN_SIGNATURE_INVALID' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encodedBody, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'TOKEN_MALFORMED' };
  }
  if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
    return { valid: false, reason: 'TOKEN_EXPIRED' };
  }
  return { valid: true, payload };
}

/** @param {string} keyId */
export function hashApiKey(keyId) {
  return crypto.createHash('sha256').update(keyId).digest('hex');
}

export function generateApiKey() {
  const secret = crypto.randomBytes(24).toString('base64url');
  return {
    key: `${API_KEY_PREFIX}${secret}`,
    hash: hashApiKey(`${API_KEY_PREFIX}${secret}`),
    prefix: `${API_KEY_PREFIX}${secret.slice(0, 6)}`,
  };
}

/**
 * @param {string} token
 * @param {{ secret: string, appId: string, packageId: string, expiresInSeconds?: number }} opts
 */
export function issueRuntimeToken(token, opts) {
  return signToken({ typ: 'apex-runtime-access', appId: opts.appId, packageId: opts.packageId }, { secret: opts.secret, expiresInSeconds: opts.expiresInSeconds ?? 900 });
}

/**
 * @param {string} token
 * @param {string} secret
 * @param {{ appId: string }} expected
 */
export function verifyRuntimeToken(token, secret, expected) {
  const result = verifyToken(token, secret);
  if (!result.valid) return result;
  if (result.payload?.typ !== 'apex-runtime-access') return { valid: false, reason: 'TOKEN_WRONG_TYPE' };
  if (expected.appId && result.payload.appId !== expected.appId) return { valid: false, reason: 'TOKEN_WRONG_APP' };
  return result;
}

export { timingSafeEqual };
