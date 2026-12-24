/**
 * api/auth.js — authentication and authorization adapter.
 *
 * Standalone mode (default): local accounts with scrypt password hashes, HMAC
 * session tokens and hashed API keys.
 *
 * APEX Accounts mode (when APEX_ACCOUNTS_URL is configured): bearer tokens that
 * the local secret cannot verify are verified by APEX Accounts — locally against
 * a published JWKS when APEX_ACCOUNTS_JWKS_URL is set, otherwise by
 * introspection through GET /api/v1/auth/me. A verified external subject is
 * mirrored into the local user table on first sight so ownership and audit
 * records keep working. See accounts/APEX-ACCOUNTS.md for the verified surface.
 */
import crypto from 'node:crypto';
import { ApiError } from './http.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  generateApiKey,
  hashApiKey,
  API_KEY_PREFIX,
} from '../security/auth-crypto.js';
import { newId } from '../storage/file-store.js';
import { createApexAccounts } from '../accounts/APEX-ACCOUNTS.js';

export class AuthService {
  /** @param {{ store: import('../storage/file-store.js').FileStore, config: import('../config/index.js').ApexConfig }} opts */
  constructor(opts) {
    this.store = opts.store;
    this.config = opts.config;
    /** @type {import('../accounts/APEX-ACCOUNTS.js').ApexAccounts|null} */
    this.accounts = opts.accounts ?? createApexAccounts(this.config.auth);
  }

  /**
   * @param {string} email
   * @param {string} password
   * @param {{ name?: string }} [extra]
   */
  async register(email, password, extra = {}) {
    const normalized = normalizeEmail(email);
    if (!normalized) throw new ApiError(400, 'INVALID_EMAIL', 'A valid email address is required');
    if (!password || password.length < 8) throw new ApiError(400, 'WEAK_PASSWORD', 'Password must be at least 8 characters');
    const existing = this.store.find('users', (/** @type {any} */ u) => u.email === normalized)[0];
    if (existing) throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists');

    const credentials = hashPassword(password);
    const user = {
      id: newId('usr'),
      email: normalized,
      name: extra.name ?? normalized.split('@')[0],
      password: credentials,
      provider: 'local',
      createdAt: new Date().toISOString(),
    };
    await this.store.transaction(() => this.store.set('users', user.id, user));
    return { user: publicUser(user), token: this.issueToken(user) };
  }

  /** @param {string} email @param {string} password */
  async login(email, password) {
    const normalized = normalizeEmail(email);
    const user = this.store.find('users', (/** @type {any} */ u) => u.email === normalized)[0];
    if (!user || !verifyPassword(password, user.password)) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    }
    return { user: publicUser(user), token: this.issueToken(user) };
  }

  /** @param {any} user */
  issueToken(user) {
    return signToken({ sub: user.id, email: user.email, typ: 'apex-session' }, { secret: this.config.auth.jwtSecret, expiresInSeconds: this.config.auth.tokenTtlSeconds });
  }

  /** @param {string} userId @param {string} name */
  async createApiKey(userId, name = 'default') {
    const user = this.store.get('users', userId);
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    const generated = generateApiKey();
    const record = {
      id: newId('key'),
      userId,
      name,
      prefix: generated.prefix,
      hash: generated.hash,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.store.transaction(() => this.store.set('apiKeys', record.id, record));
    return { id: record.id, prefix: record.prefix, name: record.name, key: generated.key };
  }

  /** @param {string} userId */
  listApiKeys(userId) {
    return this.store
      .find('apiKeys', (/** @type {any} */ k) => k.userId === userId)
      .map((/** @type {any} */ k) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, revokedAt: k.revokedAt }));
  }

  /** @param {string} keyId @param {string} userId */
  async revokeApiKey(keyId, userId) {
    const record = this.store.get('apiKeys', keyId);
    if (!record) throw new ApiError(404, 'API_KEY_NOT_FOUND', 'API key not found');
    if (record.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'This API key belongs to another account');
    record.revokedAt = new Date().toISOString();
    await this.store.transaction(() => this.store.set('apiKeys', keyId, record));
    return { ok: true };
  }

  /**
   * Resolve the caller from the request.
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<{ user: { id: string, email: string, name: string }|null, method: string }>}
   */
  async resolveRequest(req) {
    const header = req.headers.authorization;
    const apiKeyHeader = req.headers['x-api-key'];
    const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : null;
    const candidate = bearer ?? (typeof apiKeyHeader === 'string' ? apiKeyHeader.trim() : null);

    if (!candidate) return { user: null, method: 'none' };

    // Static API secret (APEX_API_SECRET): used by AI/MCP clients and simple scripts.
    const apiSecret = this.config.auth?.apiSecret ?? '';
    if (apiSecret && secretEquals(candidate, apiSecret)) {
      const user = await this.ensureApiSecretUser();
      return { user, method: 'api-secret' };
    }

    if (candidate.startsWith(API_KEY_PREFIX)) {
      const hash = hashApiKey(candidate);
      const record = this.store.find('apiKeys', (/** @type {any} */ k) => k.hash === hash && !k.revokedAt)[0];
      if (!record) throw new ApiError(401, 'INVALID_API_KEY', 'The API key is invalid or has been revoked');
      const user = this.store.get('users', record.userId);
      if (!user) throw new ApiError(401, 'USER_NOT_FOUND', 'The account for this API key no longer exists');
      record.lastUsedAt = new Date().toISOString();
      void this.store.transaction(() => this.store.set('apiKeys', record.id, record)).catch(() => undefined);
      return { user: publicUser(user), method: 'api-key' };
    }

    const verified = verifyToken(candidate, this.config.auth.jwtSecret);
    if (!verified.valid) {
      if (this.accounts) {
        const verdict = await this.accounts.verify(candidate);
        if (verdict.valid && verdict.user?.id) {
          const user = await this.upsertExternalUser(verdict.user);
          return { user, method: `apex-accounts:${verdict.method}` };
        }
        if (verdict.reason === 'accounts_unreachable' || verdict.reason === 'accounts_timeout') {
          throw new ApiError(502, 'ACCOUNTS_UNAVAILABLE', 'APEX Accounts is unreachable, so the token cannot be verified right now');
        }
        throw new ApiError(401, 'INVALID_TOKEN', `APEX Accounts rejected the token (${verdict.reason})`);
      }
      throw new ApiError(401, 'INVALID_TOKEN', `Token rejected (${verified.reason})`);
    }
    const payload = verified.payload ?? {};
    let user = this.store.get('users', payload.sub);
    if (!user && payload.email) {
      user = this.store.find('users', (/** @type {any} */ u) => u.email === payload.email)[0];
    }
    if (!user && payload.typ === 'apex-session') {
      throw new ApiError(401, 'USER_NOT_FOUND', 'The account for this token no longer exists');
    }
    if (!user) {
      // External identity: provision a local mirror on first use.
      user = { id: payload.sub, email: payload.email, name: payload.name ?? payload.email, provider: 'apex-accounts', createdAt: new Date().toISOString() };
      await this.store.transaction(() => this.store.set('users', user.id, user));
    }
    return { user: publicUser(user), method: 'bearer' };
  }

  /**
   * Local account that owns builds made with the static API secret. Created on
   * first use and reused afterwards, so ownership checks keep working.
   */
  async ensureApiSecretUser() {
    let user = this.store.find('users', (/** @type {any} */ u) => u.provider === 'api-secret')[0];
    if (user) return publicUser(user);
    user = {
      id: newId('usr'),
      email: 'api-secret@apex.local',
      name: 'API secret',
      provider: 'api-secret',
      createdAt: new Date().toISOString(),
    };
    await this.store.transaction(() => this.store.set('users', user.id, user));
    return publicUser(user);
  }

  /**
   * Mirror an APEX Accounts identity into the local user table. The external
   * subject becomes the local user id, so packages, builds and API keys stay
   * attached to the same identity across logins.
   * @param {{ id: string, email?: string|null, name?: string|null }} profile
   */
  async upsertExternalUser(profile) {
    const id = String(profile.id);
    let user = this.store.get('users', id);
    if (!user && profile.email) {
      user = this.store.find('users', (/** @type {any} */ u) => u.email === profile.email)[0];
    }
    if (!user) {
      user = {
        id,
        email: profile.email ?? `${id}@apex-accounts`,
        name: profile.name ?? profile.email ?? id,
        provider: 'apex-accounts',
        createdAt: new Date().toISOString(),
      };
      await this.store.transaction(() => this.store.set('users', user.id, user));
      return publicUser(user);
    }
    // Keep the local mirror in step with the identity service.
    const next = {
      ...user,
      email: profile.email ?? user.email,
      name: profile.name ?? user.name,
      provider: user.provider === 'local' ? 'local' : 'apex-accounts',
    };
    if (next.email !== user.email || next.name !== user.name) {
      await this.store.transaction(() => this.store.set('users', id, next));
    }
    return publicUser(next);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<{ id: string, email: string, name: string }>}
   */
  async requireUser(req) {
    const { user } = await this.resolveRequest(req);
    if (user) return user;
    if (this.config.auth.allowAnonymous) return { id: 'anonymous', email: 'anonymous@apex.local', name: 'Anonymous' };
    throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required: send "Authorization: Bearer <token>" or an X-API-Key header');
  }

  /**
   * Bootstrap the first account from environment variables (used on first run
   * and by the CLI). Idempotent.
   */
  async bootstrap() {
    const email = process.env.APEX_BOOTSTRAP_EMAIL;
    const password = process.env.APEX_BOOTSTRAP_PASSWORD;
    if (!email || !password) return null;
    if (this.store.find('users', (/** @type {any} */ u) => u.email === normalizeEmail(email)).length) return null;
    return this.register(email, password, { name: 'APEX Administrator' });
  }
}

/**
 * Constant-time comparison for secrets (hash first so lengths never leak).
 * @param {string} supplied
 * @param {string} expected
 */
function secretEquals(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || !supplied || !expected) return false;
  const a = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/** @param {string} email */
export function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  const trimmed = email.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : '';
}

/** @param {any} user */
export function publicUser(user) {
  return { id: user.id, email: user.email ?? `${user.id}@external`, name: user.name ?? user.id, provider: user.provider ?? 'local', createdAt: user.createdAt ?? null };
}
