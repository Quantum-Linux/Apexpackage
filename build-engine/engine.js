/**
 * build-engine/engine.js — asynchronous build orchestration.
 *
 * Owns the queue, worker lifecycle, timeouts, cancellation and the post-build
 * cloud steps. Builds run in forked worker processes so the API server never
 * compiles or executes uploaded content.
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_STATES, canTransition, isTerminal } from './states.js';
import { resolveLimits } from './limits.js';
import { readApexPackage } from '../packager/apex-reader.js';
import { issueRuntimeToken } from '../security/auth-crypto.js';
import { newId } from '../storage/file-store.js';

const WORKER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workers/build-worker.js');

/**
 * @typedef {object} BuildRecord
 * @property {string} id
 * @property {string} userId
 * @property {string} projectId
 * @property {string} uploadId
 * @property {string} status
 * @property {string|null} language
 * @property {string|null} compiler
 * @property {Array<{ t: string, level: string, message: string }>} logs
 * @property {Record<string, any>|null} error
 * @property {Record<string, any>|null} artifact
 * @property {string|null} packageId
 * @property {string} createdAt
 * @property {string|null} startedAt
 * @property {string|null} completedAt
 */

export class BuildEngine {
  /**
   * @param {{
   *   config: import('../config/index.js').ApexConfig,
   *   store: import('../storage/file-store.js').FileStore,
   *   artifactStore: import('../storage/local-artifact-store.js').LocalArtifactStore,
   *   cloud: import('../cloud-adapter/index.js').ApexCloudAdapter,
   *   storageRouter?: import('../cloud-adapter/storage-router.js').StorageRouter,
   *   concurrency?: number,
   *   logger?: (message: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.config = opts.config;
    this.store = opts.store;
    this.artifactStore = opts.artifactStore;
    this.cloud = opts.cloud;
    this.storageRouter = opts.storageRouter ?? null;
    this._storageRouterPromise = null;
    this.logger = opts.logger ?? (() => {});
    this.concurrency = opts.concurrency ?? 2;
    /** @type {Map<string, { child: import('node:child_process').ChildProcess, timer: NodeJS.Timeout, startedAt: number }>} */
    this.running = new Map();
    /** @type {string[]} */
    this.queue = [];
    this.pumping = false;
    this.stopped = false;
  }

  /**
   * Create a queued build record.
   * @param {{ userId: string, projectId: string, uploadId: string, appInfo?: Record<string, any>, options?: Record<string, any> }} input
   * @returns {Promise<BuildRecord>}
   */
  async createBuild(input) {
    const id = newId('bld');
    /** @type {BuildRecord} */
    const record = {
      id,
      userId: input.userId,
      projectId: input.projectId,
      uploadId: input.uploadId,
      status: 'queued',
      language: null,
      compiler: null,
      logs: [{ t: new Date().toISOString(), level: 'info', message: `build ${id} queued` }],
      error: null,
      artifact: null,
      packageId: null,
      appInfo: input.appInfo ?? {},
      options: input.options ?? {},
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
    };
    await this.store.transaction(() => this.store.set('builds', id, record));
    this.enqueue(id);
    return record;
  }

  /** @param {string} buildId */
  enqueue(buildId) {
    if (!this.queue.includes(buildId)) this.queue.push(buildId);
    void this.pump();
  }

  async pump() {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (this.running.size < this.concurrency && this.queue.length > 0) {
        const buildId = this.queue.shift();
        if (!buildId) break;
        const record = this.store.get('builds', buildId);
        if (!record || record.status !== 'queued') continue;
        this.startWorker(buildId);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** @param {string} buildId */
  startWorker(buildId) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    const upload = this.store.get('uploads', record.uploadId);
    if (!upload || !fs.existsSync(upload.path)) {
      void this.failBuild(buildId, {
        code: 'UPLOAD_MISSING',
        message: 'The uploaded archive for this build no longer exists. Upload the project again.',
      });
      return;
    }

    const limits = resolveLimits(this.config.limits);
    const startedAt = Date.now();
    this.transition(buildId, 'analyzing', 'starting isolated build worker');
    this.logger(`[build ${buildId}] worker starting (pipeline for upload ${record.uploadId})`);

    const child = fork(WORKER_PATH, [], {
      execArgv: [`--max-old-space-size=${limits.maxBuildMemoryMb}`],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        NODE_ENV: 'production',
        APEX_BUILD_WORKER: '1',
      },
    });

    child.stdout?.on('data', (chunk) => this.logger(`[build ${buildId}] ${chunk.toString().trim()}`));
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString().trim();
      this.logger(`[build ${buildId}] stderr: ${text}`);
      this.appendLog(buildId, 'warn', text.slice(0, 4000));
    });

    const timer = setTimeout(() => {
      this.appendLog(buildId, 'error', `build exceeded the ${limits.maxBuildMs}ms limit and was terminated`);
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      void this.failBuild(buildId, { code: 'BUILD_TIMEOUT', message: `Build exceeded the ${Math.round(limits.maxBuildMs / 1000)}s time limit` });
    }, limits.maxBuildMs);

    this.running.set(buildId, { child, timer, startedAt });
    this.transition(buildId, 'analyzing', 'queued in worker');

    child.on('message', (message) => {
      const msg = /** @type {any} */ (message);
      if (!msg || !msg.type) return;
      if (msg.type === 'ready') return;
      if (msg.type === 'progress') {
        this.applyWorkerState(buildId, msg.state, msg.detail);
        return;
      }
      if (msg.type === 'log') {
        this.appendLog(buildId, 'info', msg.line);
        return;
      }
      if (msg.type === 'done') {
        clearTimeout(timer);
        this.running.delete(buildId);
        void this.finishBuild(buildId, msg.result).finally(() => void this.pump());
        return;
      }
      if (msg.type === 'error') {
        clearTimeout(timer);
        this.running.delete(buildId);
        void this.failBuild(buildId, msg.error).finally(() => void this.pump());
        return;
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      this.running.delete(buildId);
      void this.failBuild(buildId, { code: 'WORKER_ERROR', message: `Build worker failed: ${err.message}` });
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (!this.running.has(buildId)) return;
      this.running.delete(buildId);
      const current = this.store.get('builds', buildId);
      if (current && !isTerminal(current.status)) {
        void this.failBuild(buildId, {
          code: 'WORKER_EXIT',
          message: `Build worker exited unexpectedly (code ${code}, signal ${signal})`,
        });
      }
      void this.pump();
    });

    child.send({
      type: 'start',
      payload: {
        buildId,
        projectId: record.projectId,
        uploadPath: upload.path,
        workDir: path.join(this.config.server.workDir, 'workspaces'),
        artifactDir: path.join(this.config.server.artifactDir, 'packages'),
        limits,
        signing: {
          privateKeyPem: this.config.signing.privateKeyPem,
          keysDir: this.config.signing.keysDir,
          keyId: this.config.signing.keyId,
        },
        appInfo: record.appInfo ?? {},
      },
    });
  }

  /**
   * @param {string} buildId
   * @param {string} state
   * @param {string} [detail]
   */
  applyWorkerState(buildId, state, detail) {
    if (!BUILD_STATES.includes(state)) return;
    const record = this.store.get('builds', buildId);
    if (!record || isTerminal(record.status)) return;
    if (!canTransition(record.status, state)) return;
    if (record.status === state) return;
    this.transition(buildId, state, detail);
  }

  /**
   * @param {string} buildId
   * @param {string} state
   * @param {string} [detail]
   */
  transition(buildId, state, detail) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    record.status = state;
    if (state === 'analyzing' && !record.startedAt) record.startedAt = new Date().toISOString();
    this.appendLog(buildId, 'state', `→ ${state}${detail ? ` (${detail})` : ''}`, state);
  }

  /**
   * @param {string} buildId
   * @param {string} level
   * @param {string} message
   * @param {string} [state]
   */
  appendLog(buildId, level, message, state) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    record.logs.push({ t: new Date().toISOString(), level, message: String(message).slice(0, 8000) });
    if (record.logs.length > 5000) record.logs.splice(0, record.logs.length - 5000);
    if (state) record.status = state;
    // Persist asynchronously; the in-memory record is authoritative for readers.
    void this.store.transaction(() => this.store.set('builds', buildId, record)).catch(() => undefined);
  }

  /**
   * Post-build: upload artifact, create deployment, publish package records.
   * @param {string} buildId
   * @param {any} result
   */
  async finishBuild(buildId, result) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    const userId = record.userId;
    const projectId = record.projectId;

    this.appendLog(buildId, 'state', '→ uploading (artifact already stored locally, syncing to APEX CLOUD)', 'uploading');
    const buffer = fs.readFileSync(result.artifactPath);
    const pkg = readApexPackage(buffer);
    const metadata = {
      packageId: result.packageId,
      appId: result.header.appId,
      appName: result.header.appName,
      version: result.header.appVersion,
      runtimeVersion: result.header.runtimeVersion,
      entry: result.header.entry,
      buildId,
      projectId,
      createdAt: result.header.createdAt,
      digest: result.fileDigest,
      signature: result.header.signature ? { alg: 'ed25519', keyId: result.header.signature.keyId } : null,
      entries: result.entries,
    };

    let cloudUpload;
    try {
      cloudUpload = await this.cloud.uploadArtifact({
        appId: result.header.appId,
        packageId: result.packageId,
        buffer,
        metadata,
      });
    } catch (err) {
      cloudUpload = { ok: false, provider: 'none', error: (err && err.message) || String(err) };
    }

    // Mirror the compiled source bundle to the configured storage backend so the
    // .apx stays endpoint-only while the real modules live in the chosen store.
    let sourceBundleSync = { ok: false, provider: 'local', reason: 'no bundle' };
    try {
      if (result.sourceBundlePath && fs.existsSync(result.sourceBundlePath)) {
        const { createStorageRouter } = await import('../cloud-adapter/storage-router.js');
        const router = this.storageRouter ?? createStorageRouter(this.config);
        this.storageRouter = router;
        const bundleBuffer = fs.readFileSync(result.sourceBundlePath);
        const key = `source-bundles/${result.header.appId}/${result.packageId}.json`;
        sourceBundleSync = await router.putSource(key, bundleBuffer, 'application/json');
        this.appendLog(
          buildId,
          sourceBundleSync.ok ? 'info' : 'warn',
          sourceBundleSync.ok
            ? `source bundle mirrored to ${sourceBundleSync.provider}: ${sourceBundleSync.key ?? key}`
            : `source bundle mirror skipped: ${sourceBundleSync.error ?? sourceBundleSync.reason ?? 'unknown reason'} (bundle remains local)`
        );
      }
    } catch (err) {
      sourceBundleSync = { ok: false, provider: 'none', error: (err && err.message) || String(err) };
      this.appendLog(buildId, 'warn', `source bundle mirror failed: ${sourceBundleSync.error}`);
    }
    this.appendLog(
      buildId,
      cloudUpload.ok ? 'info' : 'warn',
      cloudUpload.ok
        ? `artifact uploaded to APEX CLOUD via ${cloudUpload.provider}: ${cloudUpload.key}`
        : `APEX CLOUD artifact upload skipped: ${cloudUpload.error ?? cloudUpload.reason ?? 'unknown reason'} (artifact remains available locally)`
    );

    // Register the package.
    const access = result.manifest?.deployment?.access ?? 'private';
    const packageRecord = {
      id: result.packageId,
      userId,
      projectId,
      buildId,
      appId: result.header.appId,
      appName: result.header.appName,
      version: result.header.appVersion,
      runtimeVersion: result.header.runtimeVersion,
      entry: result.header.entry,
      access,
      artifactPath: result.artifactPath,
      sourceBundlePath: result.sourceBundlePath ?? null,
      sourceBundleSync: sourceBundleSync,
      artifactBytes: result.artifactBytes,
      digest: result.fileDigest,
      signature: result.signing,
      header: result.header,
      integrity: result.integrity,
      manifest: result.manifest,
      entries: result.entries,
      detection: result.detection,
      compiler: result.compiler,
      cloud: {
        provider: cloudUpload.provider,
        key: cloudUpload.key ?? null,
        url: cloudUpload.url ?? null,
        uploadedAt: cloudUpload.ok ? new Date().toISOString() : null,
        error: cloudUpload.ok ? null : cloudUpload.error ?? cloudUpload.reason ?? null,
      },
      stats: result.stats,
      createdAt: new Date().toISOString(),
      deployments: [],
    };

    this.appendLog(buildId, 'state', '→ deploying (creating runtime endpoint)', 'deploying');
    const runtimeUrl = `${this.config.server.publicUrl}/runtime/${encodeURIComponent(result.header.appId)}`;
    let deployment;
    try {
      deployment = await this.cloud.createDeployment({
        appId: result.header.appId,
        packageId: result.packageId,
        access,
        runtimeUrl,
        metadata: { buildId, digest: result.fileDigest },
      });
    } catch (err) {
      deployment = { ok: false, provider: 'local', url: runtimeUrl, error: (err && err.message) || String(err) };
    }

    const deploymentRecord = {
      id: deployment.deploymentId ?? newId('dep'),
      userId,
      projectId,
      packageId: result.packageId,
      appId: result.header.appId,
      appName: result.header.appName,
      version: result.header.appVersion,
      access,
      url: deployment.url ?? runtimeUrl,
      localRuntimeUrl: runtimeUrl,
      cloudRuntimeUrl: deployment.cloudRuntimeUrl ?? null,
      provider: deployment.provider ?? 'local',
      status: deployment.ok === false ? 'degraded' : 'active',
      note: deployment.note ?? null,
      error: deployment.error ?? null,
      createdAt: new Date().toISOString(),
      buildId,
    };
    // Runtime access token for private deployments.
    const runtimeToken =
      access === 'private'
        ? issueRuntimeToken('x', {
            secret: this.config.auth.jwtSecret,
            appId: result.header.appId,
            packageId: result.packageId,
            expiresInSeconds: 30 * 24 * 60 * 60,
          })
        : null;
    deploymentRecord.runtimeToken = runtimeToken;

    packageRecord.deployments.push(deploymentRecord.id);
    packageRecord.runtimeUrl = runtimeUrl;
    packageRecord.entryUrl = runtimeToken ? `${runtimeUrl}?token=${runtimeToken}` : runtimeUrl;

    await this.store.transaction(() => {
      this.store.set('packages', result.packageId, packageRecord);
      this.store.set('deployments', deploymentRecord.id, deploymentRecord);
      const current = this.store.get('builds', buildId) ?? record;
      current.status = 'completed';
      current.language = result.detection.language;
      current.compiler = result.compiler;
      current.pipeline = result.detection.pipeline;
      current.packageId = result.packageId;
      current.deploymentId = deploymentRecord.id;
      current.package = {
        packageId: result.packageId,
        appId: result.header.appId,
        version: result.header.appVersion,
        bytes: result.artifactBytes,
        digest: result.fileDigest,
        entries: result.entries.length,
        access,
      };
      current.deployment = { url: deploymentRecord.url, provider: deploymentRecord.provider, status: deploymentRecord.status };
      current.artifact = {
        path: result.artifactPath,
        bytes: result.artifactBytes,
        digest: result.fileDigest,
        downloadUrl: `/api/packages/${result.packageId}/download`,
      };
      current.stats = result.stats;
      current.detection = { language: result.detection.language, confidence: result.detection.confidence, evidence: result.detection.evidence };
      current.manifest = {
        appId: result.manifest.id,
        name: result.manifest.name,
        version: result.manifest.version,
        entry: result.manifest.entry,
        capabilities: result.manifest.capabilities,
        generatedFields: result.manifest.generatedFields,
        sourcePath: result.manifest.sourcePath,
      };
      current.signing = result.signing;
      current.error = null;
      current.completedAt = new Date().toISOString();
      this.store.set('builds', buildId, current);
      return true;
    });

    this.logger(`[build ${buildId}] completed → package ${result.packageId} (${result.artifactBytes} bytes) at ${deploymentRecord.url}`);
    this.pruneLogs(buildId);
  }

  /** @param {string} buildId @param {Record<string, any>} error */
  async failBuild(buildId, error) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    record.status = 'failed';
    record.error = {
      code: error.code ?? 'BUILD_FAILED',
      message: error.message ?? 'Build failed',
      hint: error.hint ?? null,
      details: error.details ?? null,
      at: new Date().toISOString(),
    };
    record.completedAt = new Date().toISOString();
    record.logs.push({ t: new Date().toISOString(), level: 'error', message: `build failed [${record.error.code}]: ${record.error.message}` });
    if (record.error.hint) record.logs.push({ t: new Date().toISOString(), level: 'error', message: `hint: ${record.error.hint}` });
    await this.store.transaction(() => this.store.set('builds', buildId, record));
    this.logger(`[build ${buildId}] failed [${record.error.code}]: ${record.error.message}`);
    this.pruneLogs(buildId);
  }

  /** @param {string} buildId */
  pruneLogs(buildId) {
    const record = this.store.get('builds', buildId);
    if (!record) return;
    record.logs = record.logs.slice(-500);
    void this.store.transaction(() => this.store.set('builds', buildId, record)).catch(() => undefined);
  }

  /**
   * Cancel a queued or running build.
   * @param {string} buildId
   * @param {string} userId
   */
  async cancel(buildId, userId) {
    const record = this.store.get('builds', buildId);
    if (!record) return { ok: false, code: 'NOT_FOUND' };
    if (record.userId !== userId) return { ok: false, code: 'FORBIDDEN' };
    if (isTerminal(record.status)) return { ok: false, code: 'ALREADY_FINISHED', status: record.status };

    this.queue = this.queue.filter((id) => id !== buildId);
    const running = this.running.get(buildId);
    if (running) {
      clearTimeout(running.timer);
      try {
        running.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      this.running.delete(buildId);
    }
    record.status = 'cancelled';
    record.completedAt = new Date().toISOString();
    record.logs.push({ t: new Date().toISOString(), level: 'warn', message: 'build cancelled by user' });
    await this.store.transaction(() => this.store.set('builds', buildId, record));
    return { ok: true };
  }

  /** Resume queued builds after a restart. */
  async recover() {
    const builds = this.store.find('builds', (/** @type {any} */ b) => b.status === 'queued');
    for (const build of builds) this.enqueue(build.id);
    // Anything mid-flight was interrupted by the restart.
    for (const build of this.store.find('builds', (/** @type {any} */ b) => !isTerminal(b.status) && b.status !== 'queued')) {
      await this.failBuild(build.id, { code: 'BUILD_INTERRUPTED', message: 'The build was interrupted by a service restart. Re-run the build.' });
    }
  }

  stop() {
    this.stopped = true;
    for (const [buildId, running] of this.running) {
      clearTimeout(running.timer);
      try {
        running.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      this.running.delete(buildId);
    }
  }
}
