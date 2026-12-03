/**
 * cloud-adapter/client.js — HTTP client for APEX CLOUD.
 *
 * Responsibilities:
 *   - authentication: APEX CLOUD API key (X-API-Key), bearer token, or login
 *     with configured credentials
 *   - request timeouts and bounded retries with exponential backoff
 *   - structured errors that distinguish "endpoint not deployed" (404) from
 *     genuine failures, so capability probing never mistakes a missing route
 *     for an outage
 *   - a single place where the base URL is applied (APEX_CLOUD_URL)
 */

export class CloudError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, endpoint?: string, body?: unknown, retryable?: boolean }} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'CloudError';
    this.status = opts.status ?? 0;
    this.code = opts.code ?? 'CLOUD_ERROR';
    this.endpoint = opts.endpoint;
    this.body = opts.body;
    this.retryable = opts.retryable ?? false;
  }
}

export class ApexCloudClient {
  /**
   * @param {{ baseUrl: string, token?: string, apiKey?: string, email?: string, password?: string, timeoutMs?: number, retries?: number, fetchImpl?: typeof fetch }} opts
   */
  constructor(opts) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    // APEX CLOUD API keys (X-API-Key) are the documented machine credential.
    this.apiKey = opts.apiKey ?? '';
    this.token = opts.token ?? '';
    this.email = opts.email ?? '';
    this.password = opts.password ?? '';
    this.timeoutMs = opts.timeoutMs ?? 20000;
    this.retries = Math.max(0, opts.retries ?? 3);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    /** @type {string|null} */
    this.tokenSource = this.token ? 'env' : this.apiKey ? 'api-key' : null;
    /** @type {'api-key'|'bearer'|'login'|null} */
    this.authMethod = this.apiKey ? 'api-key' : this.token ? 'bearer' : null;
    /** @type {Array<{ at: string, method: string, path: string, status: number, ms: number }>} */
    this.requestLog = [];
  }

  /** @param {string} p */
  url(p) {
    return `${this.baseUrl}${p.startsWith('/') ? p : `/${p}`}`;
  }

  get configured() {
    return Boolean(this.apiKey || this.token || (this.email && this.password) || this.tokenSource);
  }

  /**
   * Obtain a bearer token using configured credentials (no-op when one exists).
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async authenticate() {
    if (this.apiKey) return { ok: true, method: 'api-key' };
    if (this.token) return { ok: true, method: 'bearer' };
    if (!this.email || !this.password) {
      return { ok: false, reason: 'No APEX CLOUD credentials configured (set APEX_PACKAGE_KEY, APEX_CLOUD_TOKEN or APEX_CLOUD_EMAIL/APEX_CLOUD_PASSWORD)' };
    }
    try {
      const res = await this.requestRaw('POST', '/api/v1/auth/login', { body: { email: this.email, password: this.password }, retries: 0 });
      const body = /** @type {any} */ (res.body);
      const token = body?.token ?? body?.accessToken ?? body?.data?.token;
      if (!token) return { ok: false, reason: 'APEX CLOUD login succeeded but returned no token' };
      this.token = String(token);
      this.tokenSource = 'login';
      this.authMethod = 'login';
      return { ok: true, method: 'login' };
    } catch (err) {
      return { ok: false, reason: `APEX CLOUD login failed: ${(err && err.message) || err}` };
    }
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown, headers?: Record<string,string>, retries?: number, expectJson?: boolean, rawBody?: Buffer|string, contentType?: string }} [opts]
   */
  async request(method, path, opts = {}) {
    const res = await this.requestRaw(method, path, opts);
    return res.body;
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown, headers?: Record<string,string>, retries?: number, expectJson?: boolean, rawBody?: Buffer|string, contentType?: string }} [opts]
   * @returns {Promise<{ status: number, body: any, headers: Headers, buffer: Buffer }>}
   */
  async requestRaw(method, path, opts = {}) {
    const attempts = (opts.retries ?? this.retries) + 1;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const started = Date.now();
      /** @type {Record<string,string>} */
      const headers = { accept: 'application/json, */*', ...(opts.headers ?? {}) };
      if (this.apiKey) headers['x-api-key'] = this.apiKey;
      else if (this.token) headers.authorization = `Bearer ${this.token}`;
      let body;
      if (opts.rawBody !== undefined) {
        body = opts.rawBody;
        headers['content-type'] = opts.contentType ?? 'application/octet-stream';
      } else if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers['content-type'] = 'application/json';
      }

      try {
        const response = await this.fetchImpl(this.url(path), { method, headers, body, signal: controller.signal });
        const buffer = Buffer.from(await response.arrayBuffer());
        const text = buffer.toString('utf8');
        let parsed = null;
        const contentType = response.headers.get('content-type') ?? '';
        if (text && (contentType.includes('json') || /^[\[{]/.test(text.trim()))) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        } else {
          parsed = text;
        }
        this.requestLog.push({ at: new Date().toISOString(), method, path, status: response.status, ms: Date.now() - started });
        if (this.requestLog.length > 200) this.requestLog.shift();

        if (response.status === 404) {
          throw new CloudError(`APEX CLOUD endpoint not deployed: ${method} ${path}`, {
            status: 404,
            code: 'ENDPOINT_NOT_DEPLOYED',
            endpoint: path,
            body: parsed,
          });
        }
        if (response.status === 401 || response.status === 403) {
          throw new CloudError(`APEX CLOUD rejected the request (${response.status}) for ${method} ${path}`, {
            status: response.status,
            code: 'CLOUD_UNAUTHORIZED',
            endpoint: path,
            body: parsed,
          });
        }
        if (!response.ok) {
          const retryable = response.status >= 500 || response.status === 429;
          const error = new CloudError(`APEX CLOUD ${method} ${path} failed with ${response.status}`, {
            status: response.status,
            code: 'CLOUD_REQUEST_FAILED',
            endpoint: path,
            body: parsed,
            retryable,
          });
          if (retryable && attempt < attempts) {
            lastError = error;
            await sleep(backoff(attempt));
            continue;
          }
          throw error;
        }
        return { status: response.status, body: parsed, headers: response.headers, buffer };
      } catch (err) {
        if (err instanceof CloudError && !err.retryable) throw err;
        lastError = err;
        const isAbort = err && (/** @type {any} */ (err).name === 'AbortError');
        if (attempt < attempts) {
          await sleep(backoff(attempt));
          continue;
        }
        if (err instanceof CloudError) throw err;
        throw new CloudError(
          isAbort
            ? `APEX CLOUD request timed out after ${this.timeoutMs}ms: ${method} ${path}`
            : `APEX CLOUD request failed: ${method} ${path}: ${(err && err.message) || err}`,
          { code: isAbort ? 'CLOUD_TIMEOUT' : 'CLOUD_NETWORK', endpoint: path, retryable: false }
        );
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new CloudError(`APEX CLOUD request failed after ${attempts} attempts: ${method} ${path}`, { endpoint: path });
  }
}

/** @param {number} attempt */
function backoff(attempt) {
  return Math.min(4000, 250 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 100);
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
