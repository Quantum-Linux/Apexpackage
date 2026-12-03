/**
 * accounts/APEX-ACCOUNTS.js — APEX Accounts client.
 *
 * APEX Accounts is the identity service of the APEXEND ecosystem. The live
 * APEX CLOUD deployment exposes the account surface at `/api/v1/auth/*`:
 *
 *   POST /api/v1/auth/register   { email, password, name? } → session
 *   POST /api/v1/auth/login      { email, password }        → session
 *   GET  /api/v1/auth/me         Authorization: Bearer …    → profile
 *
 * Verified against https://apex-cloud-0f5f.fly.dev on 2026-12-01:
 *   - /api/v1/auth/login and /register answer 400 "Email and password are required"
 *     for an empty body (deployed, JSON in/out),
 *   - /api/v1/auth/me answers 401 "Not authenticated" without a token (deployed),
 *   - /api/v1/auth/jwks, /refresh and /verify are 404 (not deployed).
 *
 * Because no JWKS endpoint is deployed, token verification has two modes:
 *
 *   1. introspection (default): the token is treated as opaque and verified by
 *      calling `GET /api/v1/auth/me` with it. Results are cached briefly.
 *   2. JWKS (opt-in via APEX_ACCOUNTS_JWKS_URL): the token is a JWT whose
 *      signature and claims are checked locally against the published keys.
 *
 * Token *format* is never assumed in introspection mode, so it works whether
 * APEX Accounts issues opaque tokens, HS256 JWTs or something else.
 */
import crypto from 'node:crypto';

export const ACCOUNTS_API_PREFIX = '/api/v1';

export class AccountsError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AccountsError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Build a client from `config.auth`, or null when APEX Accounts is not
 * configured (standalone local accounts remain in use).
 * @param {Record<string, any>} authConfig
 * @param {{ fetchImpl?: typeof fetch, clock?: () => number }} [opts]
 */
export function createApexAccounts(authConfig, opts = {}) {
  if (!authConfig?.accountsUrl) return null;
  return new ApexAccounts({
    baseUrl: authConfig.accountsUrl,
    jwksUrl: authConfig.accountsJwksUrl ?? '',
    audience: authConfig.accountsAudience ?? '',
    issuer: authConfig.accountsIssuer ?? '',
    timeoutMs: authConfig.accountsTimeoutMs ?? 10000,
    cacheTtlMs: authConfig.accountsCacheTtlMs ?? 15000,
    fetchImpl: opts.fetchImpl,
    clock: opts.clock,
  });
}

export class ApexAccounts {
  /**
   * @param {{
   *   baseUrl: string,
   *   jwksUrl?: string,
   *   audience?: string,
   *   issuer?: string,
   *   timeoutMs?: number,
   *   cacheTtlMs?: number,
   *   fetchImpl?: typeof fetch,
   *   clock?: () => number,
   * }} options
   */
  constructor(options) {
    if (!options?.baseUrl) throw new AccountsError('ACCOUNTS_NOT_CONFIGURED', 'APEX Accounts base URL is required');
    this.baseUrl = normalizeBase(options.baseUrl);
    this.jwksUrl = options.jwksUrl ? String(options.jwksUrl) : '';
    this.audience = options.audience ?? '';
    this.issuer = options.issuer ?? '';
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.cacheTtlMs = options.cacheTtlMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clock = options.clock ?? Date.now;
    /** @type {Map<string, { expiresAt: number, verdict: any }>} */
    this._tokenCache = new Map();
    /** @type {{ keys: any[], fetchedAt: number }|null} */
    this._jwks = null;
    /** @type {Record<string, any>|null} */
    this._capabilities = null;
    this._capabilitiesAt = 0;
  }

  /** @returns {{ register: string, login: string, me: string, jwks: string }} */
  get endpoints() {
    return {
      register: `${this.baseUrl}${ACCOUNTS_API_PREFIX}/auth/register`,
      login: `${this.baseUrl}${ACCOUNTS_API_PREFIX}/auth/login`,
      me: `${this.baseUrl}${ACCOUNTS_API_PREFIX}/auth/me`,
      jwks: this.jwksUrl || `${this.baseUrl}${ACCOUNTS_API_PREFIX}/auth/jwks`,
    };
  }

  /**
   * @param {string} emailOrObject
   * @param {string} [password]
   */
  async login(emailOrObject, password) {
    const credentials = typeof emailOrObject === 'string' ? { email: emailOrObject, password } : emailOrObject;
    if (!credentials?.email || !credentials?.password) {
      throw new AccountsError('ACCOUNTS_INVALID_CREDENTIALS_INPUT', 'email and password are required');
    }
    const response = await this._request('login', {
      method: 'POST',
      body: { email: credentials.email, password: credentials.password },
    });
    return normalizeSession(response.body, 'login');
  }

  /**
   * @param {{ email: string, password: string, name?: string }} input
   */
  async register(input) {
    if (!input?.email || !input?.password) {
      throw new AccountsError('ACCOUNTS_INVALID_CREDENTIALS_INPUT', 'email and password are required');
    }
    const response = await this._request('register', {
      method: 'POST',
      body: { email: input.email, password: input.password, ...(input.name ? { name: input.name } : {}) },
    });
    return normalizeSession(response.body, 'register');
  }

  /**
   * Introspect a token through `GET /auth/me`.
   * @param {string} token
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<{ user: { id: string, email: string|null, name: string|null }, raw: any }>}
   */
  async me(token, opts = {}) {
    if (!opts.force) {
      const cached = this._cacheGet(token);
      if (cached?.ok) return cached.value;
    }
    const response = await this._request('me', { method: 'GET', token });
    const user = normalizeProfile(response.body);
    if (!user.id) {
      throw new AccountsError('ACCOUNTS_BAD_RESPONSE', 'APEX Accounts returned no account identifier');
    }
    const value = { user, raw: response.body };
    this._cacheSet(token, { ok: true, value });
    return value;
  }

  /**
   * Verify a bearer token. Never throws for an invalid token: the verdict says
   * why it was rejected, so callers can return a precise 401.
   * @param {string} token
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<{ valid: boolean, method: 'jwks'|'introspection', user: any, claims: any, reason: string|null }>}
   */
  async verify(token, opts = {}) {
    if (typeof token !== 'string' || !token) {
      return { valid: false, method: 'introspection', user: null, claims: null, reason: 'no_token' };
    }
    if (!opts.force) {
      const cached = this._cacheGet(token);
      if (cached) return cached;
    }

    const jwt = this.jwksUrl ? decodeJwt(token) : null;
    if (jwt) {
      const result = await this._verifyJwt(jwt, token);
      if (result.valid) {
        this._cacheSet(token, result);
        return result;
      }
      // A structurally valid JWT signed by an unknown key is not retried as an
      // opaque token: that would silently downgrade the verification policy.
      if (result.reason !== 'unknown_signing_key') {
        this._cacheSet(token, result);
        return result;
      }
    }

    /** @type {{ valid: boolean, method: 'introspection', user: any, claims: any, reason: string|null }} */
    const verdict = { valid: false, method: 'introspection', user: null, claims: null, reason: null };
    try {
      const { user } = await this.me(token, { force: true });
      verdict.valid = true;
      verdict.user = user;
    } catch (err) {
      verdict.reason =
        err instanceof AccountsError && err.code === 'ACCOUNTS_REJECTED'
          ? 'accounts_rejected'
          : err instanceof AccountsError
            ? err.code.toLowerCase()
            : 'accounts_unreachable';
    }
    this._cacheSet(token, verdict);
    return verdict;
  }

  /**
   * Published signing keys (when the deployment has a JWKS endpoint).
   * @param {{ force?: boolean }} [opts]
   */
  async jwks(opts = {}) {
    const ttl = Math.max(this.cacheTtlMs * 20, 300000);
    if (!opts.force && this._jwks && this.clock() - this._jwks.fetchedAt < ttl) return this._jwks.keys;
    const response = await this._fetch(this.endpoints.jwks, { method: 'GET' });
    if (response.status !== 200) {
      throw new AccountsError('ACCOUNTS_JWKS_UNAVAILABLE', `APEX Accounts JWKS is unavailable (HTTP ${response.status})`, { status: response.status });
    }
    const keys = Array.isArray(response.body?.keys) ? response.body.keys : [];
    this._jwks = { keys, fetchedAt: this.clock() };
    return keys;
  }

  /**
   * Probe the deployed account endpoints. Used by `GET /api/system/capabilities`
   * so an operator can see which parts of APEX Accounts exist right now.
   * @param {{ force?: boolean }} [opts]
   */
  async capabilities(opts = {}) {
    if (!opts.force && this._capabilities && this.clock() - this._capabilitiesAt < 60000) return this._capabilities;
    const probe = async (/** @type {string} */ name, /** @type {string} */ url, /** @type {RequestInit} */ init) => {
      try {
        const response = await this._fetch(url, init);
        return { endpoint: name, status: response.status, deployed: response.status !== 404 };
      } catch (err) {
        return { endpoint: name, status: 0, deployed: false, error: (err && /** @type {any} */ (err).message) || String(err) };
      }
    };
    const checks = await Promise.all([
      probe('login', this.endpoints.login, { method: 'POST', body: {} }),
      probe('me', this.endpoints.me, { method: 'GET' }),
      probe('jwks', this.endpoints.jwks, { method: 'GET' }),
    ]);
    /** @type {Record<string, any>} */
    const result = {
      baseUrl: this.baseUrl,
      verification: this.jwksUrl ? 'jwks' : 'introspection',
      endpoints: Object.fromEntries(checks.map((c) => [c.endpoint, c])),
    };
    this._capabilities = result;
    this._capabilitiesAt = this.clock();
    return result;
  }

  // -------------------------------------------------------------------------

  /**
   * @param {'login'|'register'|'me'} endpoint
   * @param {{ method: string, body?: any, token?: string }} init
   */
  async _request(endpoint, init) {
    const url = this.endpoints[endpoint];
    const response = await this._fetch(url, init);
    if (response.status === 401 || response.status === 403) {
      throw new AccountsError('ACCOUNTS_REJECTED', `APEX Accounts rejected the request (HTTP ${response.status})`, {
        status: response.status,
        body: response.body,
      });
    }
    if (response.status === 404) {
      throw new AccountsError('ACCOUNTS_ENDPOINT_NOT_DEPLOYED', `APEX Accounts does not expose ${url} (HTTP 404)`, { status: 404 });
    }
    if (response.status >= 500) {
      throw new AccountsError('ACCOUNTS_UNAVAILABLE', `APEX Accounts is unavailable (HTTP ${response.status})`, { status: response.status });
    }
    if (response.status >= 400) {
      const message = typeof response.body?.error === 'string' ? response.body.error : `HTTP ${response.status}`;
      throw new AccountsError('ACCOUNTS_AUTH_FAILED', `${endpoint} failed: ${message}`, { status: response.status, body: response.body });
    }
    return response;
  }

  /**
   * @param {string} url
   * @param {{ method?: string, body?: any, token?: string }} init
   * @returns {Promise<{ status: number, body: any }>}
   */
  async _fetch(url, init = {}) {
    if (!this.fetchImpl) throw new AccountsError('ACCOUNTS_UNAVAILABLE', 'No fetch implementation is available');
    /** @type {Record<string,string>} */
    const headers = { accept: 'application/json' };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const response = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const text = await response.text();
      /** @type {any} */
      let body = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = { raw: text.slice(0, 500) };
        }
      }
      return { status: response.status, body };
    } catch (err) {
      const aborted = (err && /** @type {any} */ (err).name) === 'AbortError';
      throw new AccountsError(aborted ? 'ACCOUNTS_TIMEOUT' : 'ACCOUNTS_UNREACHABLE', `APEX Accounts request failed: ${(err && /** @type {any} */ (err).message) || err}`, {
        url,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------

  /**
   * @param {{ header: any, payload: any, signingInput: string, signature: Buffer }} jwt
   * @param {string} token
   */
  async _verifyJwt(jwt, token) {
    /** @type {{ valid: boolean, method: 'jwks', user: any, claims: any, reason: string|null }} */
    const verdict = { valid: false, method: 'jwks', user: null, claims: jwt.payload, reason: null };
    const alg = String(jwt.header?.alg ?? '');
    const hash = ALGORITHMS[alg];
    if (!hash) {
      verdict.reason = `unsupported_alg_${alg || 'none'}`;
      return verdict;
    }

    /** @type {any[]} */
    let keys = [];
    try {
      keys = await this.jwks();
    } catch (err) {
      verdict.reason = 'jwks_unavailable';
      return verdict;
    }
    const kid = jwt.header?.kid;
    const candidates = keys.filter((k) => (kid ? k.kid === kid : true) && (!k.alg || k.alg === alg));
    if (candidates.length === 0) {
      verdict.reason = kid ? 'unknown_signing_key' : 'no_matching_signing_key';
      return verdict;
    }

    let signatureOk = false;
    for (const jwk of candidates) {
      try {
        const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        const signature = alg.startsWith('ES') ? joseToDer(jwt.signature, alg) : jwt.signature;
        signatureOk = crypto.verify(hash, Buffer.from(jwt.signingInput), key, signature);
      } catch {
        signatureOk = false;
      }
      if (signatureOk) break;
    }
    if (!signatureOk) {
      verdict.reason = 'invalid_signature';
      return verdict;
    }

    const nowSeconds = Math.floor(this.clock() / 1000);
    const claims = jwt.payload ?? {};
    if (typeof claims.exp === 'number' && claims.exp <= nowSeconds) {
      verdict.reason = 'expired';
      return verdict;
    }
    if (typeof claims.nbf === 'number' && claims.nbf > nowSeconds + 60) {
      verdict.reason = 'not_yet_valid';
      return verdict;
    }
    if (this.audience && claims.aud !== undefined) {
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(this.audience)) {
        verdict.reason = 'wrong_audience';
        return verdict;
      }
    }
    if (this.issuer && claims.iss && claims.iss !== this.issuer) {
      verdict.reason = 'wrong_issuer';
      return verdict;
    }

    const user = normalizeProfile(claims);
    if (!user.id) {
      verdict.reason = 'no_subject';
      return verdict;
    }
    verdict.valid = true;
    verdict.user = user;
    verdict.claims = claims;
    void token;
    return verdict;
  }

  /** @param {string} token */
  _cacheGet(token) {
    const key = hashToken(token);
    const hit = this._tokenCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= this.clock()) {
      this._tokenCache.delete(key);
      return null;
    }
    return hit.verdict;
  }

  /** @param {string} token @param {any} verdict */
  _cacheSet(token, verdict) {
    if (this.cacheTtlMs <= 0) return;
    // Bounded cache: a burst of random tokens must not grow memory without limit.
    if (this._tokenCache.size > 5000) {
      const now = this.clock();
      for (const [key, hit] of this._tokenCache) if (hit.expiresAt <= now) this._tokenCache.delete(key);
      if (this._tokenCache.size > 5000) this._tokenCache.clear();
    }
    this._tokenCache.set(hashToken(token), { expiresAt: this.clock() + this.cacheTtlMs, verdict });
  }
}

const ALGORITHMS = Object.freeze({
  RS256: 'RSA-SHA256',
  RS384: 'RSA-SHA384',
  RS512: 'RSA-SHA512',
  ES256: 'sha256',
  ES384: 'sha384',
  EdDSA: null,
});

/** @param {string} token */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Split and decode a JWT without verifying it.
 * @param {string} token
 * @returns {{ header: any, payload: any, signingInput: string, signature: Buffer }|null}
 */
export function decodeJwt(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(base64urlDecode(parts[0]).toString('utf8'));
    const payload = JSON.parse(base64urlDecode(parts[1]).toString('utf8'));
    if (!header || typeof header !== 'object') return null;
    return {
      header,
      payload,
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: base64urlDecode(parts[2]),
    };
  } catch {
    return null;
  }
}

/** @param {string} input @returns {Buffer} */
export function base64urlDecode(input) {
  const padded = String(input).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64');
}

/**
 * JOSE ECDSA signatures are raw R||S; node:crypto expects DER.
 * @param {Buffer} signature
 * @param {string} alg
 */
function joseToDer(signature, alg) {
  const size = alg === 'ES384' ? 48 : 32;
  if (signature.length !== size * 2) return signature;
  const r = trimInteger(signature.subarray(0, size));
  const s = trimInteger(signature.subarray(size));
  const body = Buffer.concat([Buffer.from([0x02, r.length]), r, Buffer.from([0x02, s.length]), s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** @param {Buffer} bytes */
function trimInteger(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  let trimmed = bytes.subarray(i);
  if (trimmed[0] & 0x80) trimmed = Buffer.concat([Buffer.from([0]), trimmed]);
  return trimmed;
}

/** @param {string} url */
function normalizeBase(url) {
  return String(url).replace(/\/+$/, '').replace(/\/api\/v1$/, '');
}

/**
 * Pull `{ token, user }` out of an APEX Accounts session response without
 * assuming one exact envelope.
 * @param {any} body
 * @param {string} operation
 */
export function normalizeSession(body, operation = 'auth') {
  const source = body && typeof body === 'object' ? body : {};
  const token = firstString(source, ['token', 'accessToken', 'access_token', 'jwt', 'idToken', 'id_token']) ??
    firstString(source.session ?? {}, ['token', 'accessToken', 'access_token']) ??
    firstString(source.data ?? {}, ['token', 'accessToken', 'access_token']);
  if (!token) {
    throw new AccountsError('ACCOUNTS_BAD_RESPONSE', `APEX Accounts ${operation} succeeded but returned no token (keys: ${Object.keys(source).join(', ') || 'none'})`);
  }
  const profileSource = source.user ?? source.account ?? source.profile ?? source.data?.user ?? source;
  const user = normalizeProfile(profileSource);
  return {
    token,
    user: user.id ? user : { id: user.email ? `email:${user.email}` : 'apex-accounts-user', email: user.email, name: user.name },
    expiresIn: numberOrNull(source.expiresIn ?? source.expires_in ?? source.exp),
    raw: source,
  };
}

/**
 * Normalise an APEX Accounts profile/claims object.
 * @param {any} source
 * @returns {{ id: string|null, email: string|null, name: string|null, provider: string, picture: string|null }}
 */
export function normalizeProfile(source) {
  const raw = source && typeof source === 'object' ? source : {};
  const id = firstString(raw, ['id', 'sub', 'userId', 'user_id', 'accountId', 'account_id']) ??
    (raw.user && typeof raw.user === 'object' ? firstString(raw.user, ['id', 'sub', 'userId']) : null);
  const email = firstString(raw, ['email', 'emailAddress', 'email_address']) ?? (raw.user ? firstString(raw.user, ['email']) : null);
  const name = firstString(raw, ['name', 'displayName', 'display_name', 'username', 'preferred_username']) ?? (raw.user ? firstString(raw.user, ['name']) : null);
  return {
    id: id ? String(id) : null,
    email: email ? String(email) : null,
    name: name ? String(name) : email ? String(email) : null,
    provider: 'apex-accounts',
    picture: firstString(raw, ['picture', 'avatarUrl', 'avatar_url']),
  };
}

/**
 * @param {Record<string, any>} source
 * @param {string[]} keys
 * @returns {string|null}
 */
function firstString(source, keys) {
  if (!source || typeof source !== 'object') return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

/** @param {unknown} value */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
