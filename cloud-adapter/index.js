/**
 * cloud-adapter/index.js — the APEX CLOUD adapter.
 *
 * Single integration point between APEX PACKAGE and APEX CLOUD.
 *
 * What the deployed APEX CLOUD actually offers (verified 2026-12-03):
 *   - GET  /api/v1/health                     → { ok, service, version }
 *   - X-API-Key authentication for the REST API
 *   - R2 object storage: buckets, objects (PUT { key, content, encoding,
 *     contentType }), download?key=…, keyed by bucket id
 *   - /api/v1/package/* — a JavaScript Worker host (esbuild + Worker runtime).
 *     It rejects anything that is not `export default { fetch(request, env) }`,
 *     so it cannot execute an `.apex` container.
 *
 * The adapter therefore stores signed `.apex` artifacts, source archives and
 * deployment metadata in APEX CLOUD R2 objects, reports the package API as
 * present-but-incompatible, and never silently pretends an upload succeeded or
 * falls back to a non-APEX provider.
 */
import { ApexCloudClient, CloudError } from './client.js';
import { PACKAGE_API, CLOUD_V1 } from './endpoints.js';
import { sha256Hex } from '../formats/binary.js';

export { CloudError };

/**
 * @typedef {object} CloudCapabilities
 * @property {boolean} health
 * @property {boolean} cloudPackageApi — /api/v1/package/* is deployed
 * @property {boolean} packageApi — the package API can host `.apex` artifacts (always false today)
 * @property {'absent'|'protected'|'js-workers-only'|'unknown'} packageApiState
 * @property {boolean} r2
 * @property {{ name: string, id: string }|null} bucket
 * @property {boolean} authenticated
 * @property {'api-key'|'bearer'|'login'|null} authMethod
 * @property {'r2'|'none'} storageMode
 * @property {string} baseUrl
 * @property {string[]} notes
 * @property {string} checkedAt
 * @property {Array<{ endpoint: string, method: string, status: number, detail: string }>} endpoints
 */

export class ApexCloudAdapter {
  /**
   * @param {{
   *   baseUrl: string, token?: string, apiKey?: string, email?: string, password?: string,
   *   bucket?: string, timeoutMs?: number, retries?: number,
   *   fetchImpl?: typeof fetch, log?: (msg: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.client = new ApexCloudClient(opts);
    this.bucket = opts.bucket ?? 'apex-packages';
    /** @type {string|null} */
    this.bucketId = null;
    this.log = opts.log ?? (() => {});
    /** @type {CloudCapabilities|null} */
    this.capabilities = null;
    this.probedAt = 0;
    this.r2BodyShape = 'content';
  }

  get baseUrl() {
    return this.client.baseUrl;
  }

  /**
   * Resolve the configured bucket name to the id APEX CLOUD object routes take,
   * creating the bucket when it does not exist yet.
   * @returns {Promise<string>}
   */
  async resolveBucket() {
    if (this.bucketId) return this.bucketId;
    const norm = (/** @type {any} */ b) => ({ id: String(b.id ?? b.name), name: String(b.name ?? b.id), bytes: Number(b.bytes ?? 0) });
    const list = await this.client.requestRaw('GET', CLOUD_V1.buckets, { retries: 1 });
    const buckets = Array.isArray(list.body?.buckets) ? list.body.buckets.map(norm) : [];
    let found = buckets.find((/** @type {any} */ b) => b.name === this.bucket);
    if (!found) {
      try {
        await this.client.requestRaw('POST', CLOUD_V1.buckets, { body: { name: this.bucket }, retries: 0 });
      } catch (err) {
        const status = /** @type {any} */ (err)?.status ?? 0;
        if (status !== 409 && status !== 400) throw err;
      }
      const again = await this.client.requestRaw('GET', CLOUD_V1.buckets, { retries: 1 });
      found = (again.body?.buckets ?? []).map(norm).find((/** @type {any} */ b) => b.name === this.bucket);
    }
    if (!found) {
      throw new CloudError(`APEX CLOUD bucket "${this.bucket}" is unavailable and could not be created`, {
        code: 'CLOUD_BUCKET_UNAVAILABLE',
        endpoint: CLOUD_V1.buckets,
      });
    }
    this.bucketId = found.id;
    return this.bucketId;
  }

  /**
   * Probe endpoint availability. Results are cached for 60 seconds.
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<CloudCapabilities>}
   */
  async probe(opts = {}) {
    if (!opts.force && this.capabilities && Date.now() - this.probedAt < 60000) return this.capabilities;

    /** @type {CloudCapabilities} */
    const caps = {
      health: false,
      cloudPackageApi: false,
      packageApi: false,
      packageApiState: 'unknown',
      r2: false,
      bucket: null,
      authenticated: false,
      authMethod: null,
      storageMode: 'none',
      baseUrl: this.client.baseUrl,
      notes: [],
      checkedAt: new Date().toISOString(),
      endpoints: [],
    };

    const record = (endpoint, method, status, detail) => caps.endpoints.push({ endpoint, method, status, detail });

    // 1. Health
    try {
      const health = await this.client.requestRaw('GET', CLOUD_V1.health, { retries: 1 });
      caps.health = true;
      record(CLOUD_V1.health, 'GET', health.status, `service=${health.body?.service ?? 'unknown'} version=${health.body?.version ?? '?'}`);
    } catch (err) {
      caps.notes.push(`APEX CLOUD health check failed: ${(err && err.message) || err}`);
      record(CLOUD_V1.health, 'GET', /** @type {any} */ (err)?.status ?? 0, 'unreachable');
    }

    // 2. Authentication state (API key, bearer token, or login credentials)
    const auth = await this.client.authenticate();
    caps.authenticated = auth.ok;
    caps.authMethod = auth.ok ? (this.client.authMethod ?? null) : null;
    if (!auth.ok && auth.reason) caps.notes.push(auth.reason);

    // 3. Package API probe. A deployed Worker host answers the deliberately
    //    invalid build request with 400/422; a missing route answers 404. Either
    //    way the package API cannot run `.apex` containers, so it is reported
    //    as js-workers-only rather than used for artifacts.
    try {
      const probe = await this.client.requestRaw('POST', PACKAGE_API.build, { body: {}, retries: 0 });
      caps.cloudPackageApi = true;
      caps.packageApiState = 'js-workers-only';
      record(PACKAGE_API.build, 'POST', probe.status, 'deployed (JavaScript Worker host)');
      caps.notes.push(
        'APEX CLOUD exposes /api/v1/package/*, but it builds and runs JavaScript Workers with esbuild. It cannot execute .apex containers, so APEX PACKAGE stores artifacts in APEX CLOUD R2 and serves them through its own runtime adapter.'
      );
    } catch (err) {
      const status = /** @type {any} */ (err)?.status ?? 0;
      const bodyText = JSON.stringify(/** @type {any} */ (err)?.body ?? '');
      if (status === 400 || status === 422) {
        caps.cloudPackageApi = true;
        caps.packageApiState = 'js-workers-only';
        record(PACKAGE_API.build, 'POST', status, /fetch\(/.test(bodyText) || /Default export/.test(bodyText) ? 'deployed (requires fetch export; JS Workers only)' : 'deployed (validation rejected probe)');
        caps.notes.push(
          'APEX CLOUD exposes /api/v1/package/*, but it builds and runs JavaScript Workers with esbuild. It cannot execute .apex containers, so APEX PACKAGE stores artifacts in APEX CLOUD R2 and serves them through its own runtime adapter.'
        );
      } else if (status === 401 || status === 403) {
        caps.cloudPackageApi = true;
        caps.packageApiState = 'protected';
        record(PACKAGE_API.build, 'POST', status, 'protected');
        caps.notes.push('APEX CLOUD package API exists but rejected our credentials; the configured API key needs package scope.');
      } else if (status === 404) {
        caps.packageApiState = 'absent';
        record(PACKAGE_API.build, 'POST', status, 'not deployed');
        caps.notes.push('APEX CLOUD does not expose /api/v1/package/* on this deployment; artifacts are stored in APEX CLOUD R2 objects.');
      } else {
        record(PACKAGE_API.build, 'POST', status, 'inconclusive');
        caps.notes.push(`Package API probe inconclusive: ${(err && err.message) || err}`);
      }
    }

    // 4. R2 object storage (the verified storage path for `.apex` artifacts)
    if (caps.authenticated) {
      try {
        const bucketId = await this.resolveBucket();
        caps.r2 = true;
        caps.bucket = { name: this.bucket, id: bucketId };
        record(CLOUD_V1.buckets, 'GET', 200, `bucket ${this.bucket} → ${bucketId}`);
      } catch (err) {
        record(CLOUD_V1.buckets, 'GET', /** @type {any} */ (err)?.status ?? 0, 'R2 unavailable');
        caps.notes.push(`APEX CLOUD R2 storage unavailable: ${(err && err.message) || err}`);
      }
    } else {
      record(CLOUD_V1.buckets, 'GET', 0, 'skipped (no credentials)');
      caps.notes.push('No APEX CLOUD credentials: builds are mirrored locally and marked cloudSync=local-only.');
    }

    caps.storageMode = caps.r2 ? 'r2' : 'none';
    this.capabilities = caps;
    this.probedAt = Date.now();
    for (const note of caps.notes) this.log(`[apex-cloud] ${note}`);
    return caps;
  }

  /** @returns {Promise<{ ok: boolean, created?: boolean, bucketId?: string, error?: string }>} */
  async ensureBucket() {
    try {
      const before = this.bucketId;
      const bucketId = await this.resolveBucket();
      return { ok: true, created: !before, bucketId };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  /** @param {string} key @param {Buffer} buffer @param {string} contentType */
  async putObject(key, buffer, contentType = 'application/octet-stream') {
    let bucketId;
    try {
      bucketId = await this.resolveBucket();
    } catch (err) {
      return { ok: false, key, error: (err && err.message) || String(err) };
    }
    const encoded = buffer.toString('base64');
    const attempts = [
      { key, content: encoded, encoding: 'base64', contentType },
      { key, data: encoded, encoding: 'base64', contentType },
      { key, value: encoded, encoding: 'base64', contentType },
    ];
    /** @type {Error|null} */
    let lastError = null;
    for (const body of attempts) {
      try {
        const res = await this.client.requestRaw('PUT', CLOUD_V1.objects(bucketId), { body, retries: 1 });
        this.r2BodyShape = Object.keys(body).includes('content') ? 'content' : Object.keys(body).includes('data') ? 'data' : 'value';
        return { ok: true, key, status: res.status, bodyShape: this.r2BodyShape, etag: res.body?.object?.etag ?? null, digest: `sha256:${sha256Hex(buffer)}`, bytes: buffer.length };
      } catch (err) {
        lastError = /** @type {Error} */ (err);
        const status = /** @type {any} */ (err)?.status ?? 0;
        if (status === 400 || status === 422) continue; // try the next body shape
        break;
      }
    }
    return { ok: false, error: (lastError && lastError.message) || 'R2 upload failed', key };
  }

  /** @param {string} key */
  async getObject(key) {
    const bucketId = await this.resolveBucket();
    const res = await this.client.requestRaw('GET', `${CLOUD_V1.download(bucketId)}?key=${encodeURIComponent(key)}`, { retries: 1 });
    return res.buffer;
  }

  /** @param {string} [prefix] */
  async listObjects(prefix = '') {
    const bucketId = await this.resolveBucket();
    return this.client.request('GET', CLOUD_V1.objectList(bucketId, prefix));
  }

  // ---------------------------------------------------------------------
  // High level operations used by the build engine
  // ---------------------------------------------------------------------

  /**
   * Upload the original source archive to APEX CLOUD. APEX PACKAGE keeps its
   * own copy regardless (uploads are needed for rebuilds).
   * @param {{ uploadId: string, projectId: string, buffer: Buffer, filename: string }} input
   */
  async uploadSource(input) {
    const caps = await this.probe();
    const key = `sources/${input.projectId}/${input.uploadId}/${input.filename}`;
    if (caps.r2) {
      const res = await this.putObject(key, input.buffer, 'application/zip');
      return { ...res, provider: 'r2', remoteId: key };
    }
    return { ok: false, provider: 'local', reason: caps.notes[0] ?? 'APEX CLOUD is not configured', key };
  }

  /**
   * Store the signed `.apex` artifact plus its metadata sidecar in APEX CLOUD R2.
   * @param {{ appId: string, packageId: string, buffer: Buffer, metadata: Record<string, unknown> }} input
   */
  async uploadArtifact(input) {
    const caps = await this.probe();
    const key = `packages/${input.appId}/${input.packageId}.apex`;
    if (!caps.r2) {
      return { ok: false, provider: 'local', reason: caps.notes[0] ?? 'APEX CLOUD is not configured', key };
    }
    const uploaded = await this.putObject(key, input.buffer, 'application/vnd.apex.package');
    if (!uploaded.ok) return { ok: false, provider: 'r2', key, error: uploaded.error };
    const metaKey = `packages/${input.appId}/${input.packageId}.metadata.ajson`;
    const meta = await this.putObject(metaKey, Buffer.from(JSON.stringify(input.metadata, null, 2)), 'application/json');
    return {
      ok: true,
      provider: 'r2',
      key,
      metaKey: meta.ok ? metaKey : null,
      bucket: caps.bucket,
      url: `${this.baseUrl}${CLOUD_V1.download(caps.bucket?.id ?? this.bucketId)}?key=${encodeURIComponent(key)}`,
      digest: uploaded.digest,
      bytes: uploaded.bytes,
      etag: uploaded.etag ?? null,
    };
  }

  /**
   * Record the deployment: metadata in APEX CLOUD R2, runtime served by the
   * APEX PACKAGE runtime adapter (APEX CLOUD cannot execute `.apex`).
   * @param {{ appId: string, packageId: string, access: string, runtimeUrl: string, metadata: Record<string, unknown> }} input
   */
  async createDeployment(input) {
    const caps = await this.probe();
    if (caps.r2) {
      const deploymentKey = `deployments/${input.appId}/current.ajson`;
      const meta = await this.putObject(
        deploymentKey,
        Buffer.from(JSON.stringify({ appId: input.appId, packageId: input.packageId, access: input.access, runtimeUrl: input.runtimeUrl, ...input.metadata }, null, 2)),
        'application/json'
      );
      return {
        ok: true,
        provider: 'r2-metadata',
        deploymentId: `dep_${input.packageId}`,
        url: input.runtimeUrl,
        cloudRuntimeUrl: meta.ok ? `${this.baseUrl}${CLOUD_V1.download(caps.bucket?.id ?? this.bucketId)}?key=${encodeURIComponent(deploymentKey)}` : null,
        note: meta.ok ? 'Deployment metadata published to APEX CLOUD R2; runtime URL served by APEX PACKAGE.' : `R2 metadata upload failed: ${meta.error}`,
      };
    }
    return {
      ok: true,
      provider: 'local',
      deploymentId: `dep_${input.packageId}`,
      url: input.runtimeUrl,
      note: caps.notes[0] ?? 'APEX CLOUD is not configured; deployment is served locally by APEX PACKAGE.',
    };
  }

  /** @param {string} appId */
  async getRuntimePackage(appId) {
    const caps = await this.probe();
    if (caps.r2) {
      try {
        const key = `deployments/${appId}/current.ajson`;
        const buf = await this.getObject(key);
        return { ok: true, provider: 'r2', body: JSON.parse(buf.toString('utf8')) };
      } catch (err) {
        return { ok: false, provider: 'r2', error: (err && err.message) || String(err) };
      }
    }
    return { ok: false, provider: 'local', error: 'APEX CLOUD is not configured' };
  }

  /** @param {string} packageId @param {Record<string, unknown>} metadata */
  async storeMetadata(packageId, metadata) {
    const caps = await this.probe();
    if (caps.r2) {
      const key = `metadata/${packageId}.ajson`;
      return this.putObject(key, Buffer.from(JSON.stringify(metadata, null, 2)), 'application/json');
    }
    return { ok: false, reason: 'APEX CLOUD object storage is not available' };
  }

  async health() {
    try {
      const res = await this.client.requestRaw('GET', CLOUD_V1.health, { retries: 1 });
      return { ok: true, status: res.status, body: res.body };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }
}

/**
 * @param {import('../config/index.js').ApexConfig} config
 * @param {{ log?: (m: string) => void }} [opts]
 */
export function createApexCloudAdapter(config, opts = {}) {
  return new ApexCloudAdapter({
    baseUrl: config.cloud.baseUrl,
    token: config.cloud.token,
    apiKey: config.cloud.apiKey,
    email: config.cloud.email,
    password: config.cloud.password,
    bucket: config.cloud.bucket,
    timeoutMs: config.cloud.timeoutMs,
    retries: config.cloud.retries,
    log: opts.log,
  });
}
