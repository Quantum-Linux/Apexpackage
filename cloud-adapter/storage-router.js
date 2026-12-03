/**
 * cloud-adapter/storage-router.js — multi-backend storage for compiled/source
 * bundles ("fuel").
 *
 * APEX CLOUD remains the default. When configured, Cloudflare R2 and generic
 * HTTP database services can also hold the compiled source bundle, so the
 * `.apx` stays endpoint-only while the real modules live in the chosen store.
 *
 * Providers:
 *   - apex        : APEX CLOUD R2 (existing adapter)
 *   - cloudflare  : Cloudflare R2 via the REST API (account + API token + bucket)
 *   - custom      : any HTTP service exposing PUT/GET /objects?key=...
 *   - local       : no remote storage (bundle stays beside the .apx)
 *
 * Selection: APEX_STORAGE_PROVIDER env (apex|cloudflare|custom|local|auto).
 * auto = apex when APEX_PACKAGE_KEY is set, else local.
 *
 * No external dependencies; uses global fetch.
 */
import { ApexCloudAdapter, createApexCloudAdapter } from './index.js';

const PROVIDERS = ['apex', 'cloudflare', 'custom', 'local'];

function envOf(router) {
  return (k) => (router.env ? router.env[k] : process.env[k]);
}

export class StorageRouter {
  /**
   * @param {{ config?: any, log?: (m:string)=>void, fetchImpl?: typeof fetch }} opts
   */
  constructor(opts = {}) {
    this.config = opts.config ?? null;
    this.env = opts.env ?? (this.config && this.config.env) ?? process.env;
    this.log = opts.log ?? (() => {});
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this._apex = null;
  }

  get provider() {
    const e = envOf(this);
    const raw = (e('APEX_STORAGE_PROVIDER') ?? 'auto').toLowerCase();
    if (raw === 'auto') {
      return e('APEX_PACKAGE_KEY') || e('APEX_CLOUD_API_KEY') ? 'apex' : 'local';
    }
    return PROVIDERS.includes(raw) ? raw : 'local';
  }

  _apexAdapter() {
    if (this._apex) return this._apex;
    if (!this.config) return null;
    this._apex = createApexCloudAdapter(this.config, { log: this.log });
    return this._apex;
  }

  isConfigured(provider = this.provider) {
    const e = envOf(this);
    switch (provider) {
      case 'apex':
        return Boolean(e('APEX_PACKAGE_KEY') || e('APEX_CLOUD_API_KEY') || e('APEX_CLOUD_TOKEN'));
      case 'cloudflare':
        return Boolean(e('CLOUDFLARE_ACCOUNT_ID') && e('CLOUDFLARE_API_TOKEN') && e('CLOUDFLARE_R2_BUCKET'));
      case 'custom':
        return Boolean(e('STORAGE_API_URL') && e('STORAGE_API_KEY'));
      case 'local':
        return true;
      default:
        return false;
    }
  }

  async probe() {
    const p = this.provider;
    if (!this.isConfigured(p)) {
      return { provider: p, ok: false, reason: `${p} is not configured` };
    }
    if (p === 'apex') {
      const adapter = this._apexAdapter();
      if (!adapter) return { provider: p, ok: false, reason: 'no config' };
      const caps = await adapter.probe();
      return { provider: p, ok: Boolean(caps.r2), bucket: caps.bucket, notes: caps.notes };
    }
    if (p === 'cloudflare') {
      const e = envOf(this);
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(e('CLOUDFLARE_ACCOUNT_ID'))}/r2/buckets/${encodeURIComponent(e('CLOUDFLARE_R2_BUCKET'))}`;
      try {
        const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${e('CLOUDFLARE_API_TOKEN')}` } });
        return { provider: p, ok: res.ok, status: res.status, bucket: e('CLOUDFLARE_R2_BUCKET') };
      } catch (err) {
        return { provider: p, ok: false, reason: (err && err.message) || String(err) };
      }
    }
    if (p === 'custom') {
      const e = envOf(this);
      const url = `${e('STORAGE_API_URL').replace(/\/$/, '')}/health`;
      try {
        const res = await this.fetchImpl(url, { headers: { 'x-api-key': e('STORAGE_API_KEY') } });
        return { provider: p, ok: res.ok, status: res.status };
      } catch (err) {
        return { provider: p, ok: false, reason: (err && err.message) || String(err) };
      }
    }
    return { provider: 'local', ok: true, reason: 'local-only' };
  }

  /**
   * @param {string} key
   * @param {Buffer} buffer
   * @param {string} [contentType]
   */
  async putSource(key, buffer, contentType = 'application/json') {
    const p = this.provider;
    if (!this.isConfigured(p)) {
      return { ok: false, provider: 'local', reason: `${p} is not configured` };
    }
    if (p === 'apex') {
      const adapter = this._apexAdapter();
      if (!adapter) return { ok: false, provider: 'local', reason: 'no config' };
      const res = await adapter.uploadSource({ uploadId: 'bundle', projectId: 'source', buffer, filename: key.split('/').pop() || 'source-bundle.json' });
      // also store under an explicit key via putObject for addressability
      try {
        const put = await adapter.putObject(`sources/${key}`, buffer, contentType);
        if (put.ok) return { ok: true, provider: 'apex', key: `sources/${key}`, ...put };
      } catch { /* fall through */ }
      return res;
    }
    if (p === 'cloudflare') {
      const e = envOf(this);
      const accountId = e('CLOUDFLARE_ACCOUNT_ID');
      const token = e('CLOUDFLARE_API_TOKEN');
      const bucket = e('CLOUDFLARE_R2_BUCKET');
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodeURIComponent(key)}`;
      try {
        const res = await this.fetchImpl(url, {
          method: 'PUT',
          headers: { authorization: `Bearer ${token}`, 'content-type': contentType },
          body: buffer,
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) return { ok: false, provider: 'cloudflare', status: res.status, error: body?.errors?.[0]?.message || res.statusText };
        return { ok: true, provider: 'cloudflare', key, bucket, status: res.status };
      } catch (err) {
        return { ok: false, provider: 'cloudflare', error: (err && err.message) || String(err) };
      }
    }
    if (p === 'custom') {
      const e = envOf(this);
      const base = e('STORAGE_API_URL').replace(/\/$/, '');
      const url = `${base}/objects?key=${encodeURIComponent(key)}`;
      try {
        const res = await this.fetchImpl(url, {
          method: 'PUT',
          headers: { 'x-api-key': e('STORAGE_API_KEY'), 'content-type': contentType },
          body: buffer,
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) return { ok: false, provider: 'custom', status: res.status, error: body?.error || res.statusText };
        return { ok: true, provider: 'custom', key, status: res.status, url: body?.url ?? url };
      } catch (err) {
        return { ok: false, provider: 'custom', error: (err && err.message) || String(err) };
      }
    }
    return { ok: false, provider: 'local', reason: 'local-only: bundle stays beside the .apx' };
  }

  /**
   * @param {string} key
   * @returns {Promise<{ ok: boolean, buffer?: Buffer, error?: string }>}
   */
  async getSource(key) {
    const p = this.provider;
    if (!this.isConfigured(p)) return { ok: false, error: `${p} not configured` };
    if (p === 'apex') {
      const adapter = this._apexAdapter();
      if (!adapter) return { ok: false, error: 'no config' };
      try {
        const buf = await adapter.getObject(key.startsWith('sources/') ? key : `sources/${key}`);
        return { ok: true, buffer: Buffer.isBuffer(buf) ? buf : Buffer.from(buf) };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    }
    if (p === 'cloudflare') {
      const e = envOf(this);
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(e('CLOUDFLARE_ACCOUNT_ID'))}/r2/buckets/${encodeURIComponent(e('CLOUDFLARE_R2_BUCKET'))}/objects/${encodeURIComponent(key)}`;
      try {
        const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${e('CLOUDFLARE_API_TOKEN')}` } });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, buffer: Buffer.from(await res.arrayBuffer()) };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    }
    if (p === 'custom') {
      const e = envOf(this);
      const base = e('STORAGE_API_URL').replace(/\/$/, '');
      const url = `${base}/objects?key=${encodeURIComponent(key)}`;
      try {
        const res = await this.fetchImpl(url, { headers: { 'x-api-key': e('STORAGE_API_KEY') } });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, buffer: Buffer.from(await res.arrayBuffer()) };
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    }
    return { ok: false, error: 'local-only' };
  }
}

export function createStorageRouter(config, opts = {}) {
  return new StorageRouter({ config, ...opts });
}

export { PROVIDERS };
