/**
 * api/service.js — application service layer.
 *
 * All business rules live here (ownership, limits, access control, versions) so
 * the HTTP routes and the CLI share one implementation and cannot drift apart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './http.js';
import { validateArchive } from '../security/archive-guard.js';
import { newId } from '../storage/file-store.js';
import { sha256Hex } from '../formats/binary.js';
import { readApexPackage, inspectPackage } from '../packager/apex-reader.js';
import { verifyRuntimeToken } from '../security/auth-crypto.js';
import { issueRuntimeToken } from '../security/auth-crypto.js';
import { describeLimits, resolveLimits } from '../build-engine/limits.js';
import { compilerCapabilities } from '../compiler/registry.js';
import { CAPABILITIES, TARGETS } from '../manifest/schema.js';
import { MCP_TOOL_NAMES } from '../mcp/tools.js';

export class ApexPackageService {
  /**
   * @param {{
   *   config: import('../config/index.js').ApexConfig,
   *   store: import('../storage/file-store.js').FileStore,
   *   artifactStore: import('../storage/local-artifact-store.js').LocalArtifactStore,
   *   cloud: import('../cloud-adapter/index.js').ApexCloudAdapter,
   *   storageRouter?: import('../cloud-adapter/storage-router.js').StorageRouter,
   *   engine: import('../build-engine/engine.js').BuildEngine,
   *   auth: import('./auth.js').AuthService,
   *   logger?: (m: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.config = opts.config;
    this.store = opts.store;
    this.artifactStore = opts.artifactStore;
    this.cloud = opts.cloud;
    this.storageRouter = opts.storageRouter ?? null;
    this.engine = opts.engine;
    this.auth = opts.auth;
    this.logger = opts.logger ?? (() => {});
    this.uploadsDir = path.join(this.config.server.dataDir, 'uploads');
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  // ------------------------------------------------------------------
  // Projects
  // ------------------------------------------------------------------

  /**
   * @param {string} userId
   * @param {{ name: string, appId?: string }} input
   */
  async createProject(userId, input) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new ApiError(400, 'PROJECT_NAME_REQUIRED', 'A project name is required');
    const project = {
      id: newId('prj'),
      userId,
      name: name.slice(0, 80),
      appId: input.appId ? String(input.appId) : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      uploads: [],
      builds: [],
      packages: [],
    };
    await this.store.transaction(() => this.store.set('projects', project.id, project));
    return project;
  }

  /** @param {string} userId */
  listProjects(userId) {
    return this.store.find('projects', (/** @type {any} */ p) => p.userId === userId).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  /** @param {string} projectId @param {string} userId */
  getProject(projectId, userId) {
    const project = this.store.get('projects', projectId);
    if (!project) throw new ApiError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    if (project.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'This project belongs to another account');
    return project;
  }

  // ------------------------------------------------------------------
  // Uploads
  // ------------------------------------------------------------------

  /**
   * Accept and validate an uploaded project archive.
   * @param {string} userId
   * @param {{ buffer: Buffer, filename?: string, projectId?: string, projectName?: string, appId?: string, autoBuild?: boolean }} input
   */
  async uploadProject(userId, input) {
    const limits = resolveLimits(this.config.limits);
    if (!input.buffer || input.buffer.length === 0) throw new ApiError(400, 'EMPTY_UPLOAD', 'The uploaded file is empty');
    if (input.buffer.length > limits.maxUploadBytes) {
      throw new ApiError(413, 'UPLOAD_TOO_LARGE', `Upload is ${input.buffer.length} bytes; the limit is ${limits.maxUploadBytes} bytes`);
    }
    // Validate before persisting anything.
    try {
      validateArchive(input.buffer, { maxFiles: limits.maxFileCount, maxTotalBytes: limits.maxExtractedBytes, maxFileBytes: 64 * 1024 * 1024 });
    } catch (err) {
      const code = /** @type {any} */ (err)?.code ?? 'ARCHIVE_INVALID';
      throw new ApiError(400, code, (err && /** @type {Error} */ (err).message) || 'Invalid project archive');
    }

    let project;
    if (input.projectId) project = this.getProject(input.projectId, userId);
    else project = await this.createProject(userId, { name: input.projectName || guessProjectName(input.filename), appId: input.appId });

    const uploadId = newId('upl');
    const digest = sha256Hex(input.buffer);
    const filePath = path.join(this.uploadsDir, `${uploadId}.zip`);
    fs.writeFileSync(filePath, input.buffer);

    const upload = {
      id: uploadId,
      userId,
      projectId: project.id,
      filename: String(input.filename ?? 'project.zip').replace(/[^\w.\- ]+/g, '_').slice(0, 120),
      path: filePath,
      bytes: input.buffer.length,
      sha256: digest,
      createdAt: new Date().toISOString(),
      cloudSync: null,
      buildId: null,
    };

    // Mirror the source archive to APEX CLOUD (best effort, reported honestly).
    try {
      const sync = await this.cloud.uploadSource({ uploadId, projectId: project.id, buffer: input.buffer, filename: upload.filename });
      upload.cloudSync = { ok: Boolean(sync.ok), provider: sync.provider, key: sync.key ?? null, error: sync.ok ? null : sync.reason ?? sync.error ?? null };
    } catch (err) {
      upload.cloudSync = { ok: false, provider: 'none', error: (err && err.message) || String(err) };
    }

    // Persist the upload first: the build queue resolves it by id immediately.
    await this.store.transaction(() => {
      this.store.set('uploads', uploadId, upload);
      project.uploads = [...new Set([...(project.uploads ?? []), uploadId])];
      project.updatedAt = new Date().toISOString();
      if (input.appId) project.appId = input.appId;
      this.store.set('projects', project.id, project);
    });

    let build = null;
    if (input.autoBuild !== false) {
      build = await this.startBuild(userId, {
        uploadId,
        appInfo: { name: project.name, appId: input.appId ?? project.appId ?? undefined },
      });
      upload.buildId = build.id;
      await this.store.transaction(() => {
        this.store.set('uploads', uploadId, upload);
        return true;
      });
    }

    return { upload: publicUpload(upload), project: { id: project.id, name: project.name, appId: project.appId }, build };
  }

  /** @param {string} uploadId @param {string} userId */
  getUpload(uploadId, userId) {
    const upload = this.store.get('uploads', uploadId);
    if (!upload) throw new ApiError(404, 'UPLOAD_NOT_FOUND', 'Upload not found');
    if (upload.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'This upload belongs to another account');
    return upload;
  }

  // ------------------------------------------------------------------
  // Builds
  // ------------------------------------------------------------------

  /**
   * @param {string} userId
   * @param {{ uploadId: string, appInfo?: Record<string, any>, options?: Record<string, any> }} input
   */
  async startBuild(userId, input) {
    const upload = this.getUpload(input.uploadId, userId);
    const build = await this.engine.createBuild({
      userId,
      projectId: upload.projectId,
      uploadId: upload.id,
      appInfo: input.appInfo ?? {},
      options: input.options ?? {},
    });
    const project = this.store.get('projects', upload.projectId);
    if (project) {
      project.builds = [...new Set([...(project.builds ?? []), build.id])];
      project.updatedAt = new Date().toISOString();
      await this.store.transaction(() => this.store.set('projects', project.id, project));
    }
    return build;
  }

  /** @param {string} buildId @param {string} userId */
  getBuild(buildId, userId) {
    const build = this.store.get('builds', buildId);
    if (!build) throw new ApiError(404, 'BUILD_NOT_FOUND', 'Build not found');
    if (build.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'This build belongs to another account');
    return build;
  }

  /**
   * @param {string} userId
   * @param {{ projectId?: string, status?: string, limit?: number }} [filters]
   */
  listBuilds(userId, filters = {}) {
    const limit = Math.min(200, filters.limit ?? 50);
    return this.store
      .find('builds', (/** @type {any} */ b) => b.userId === userId && (!filters.projectId || b.projectId === filters.projectId) && (!filters.status || b.status === filters.status))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit)
      .map(buildSummary);
  }

  /**
   * @param {string} buildId
   * @param {string} userId
   * @param {{ after?: number }} [opts]
   */
  getBuildLogs(buildId, userId, opts = {}) {
    const build = this.getBuild(buildId, userId);
    const after = Math.max(0, opts.after ?? 0);
    return {
      buildId: build.id,
      status: build.status,
      total: build.logs.length,
      nextAfter: build.logs.length,
      logs: build.logs.slice(after),
      error: build.error,
    };
  }

  /** @param {string} buildId @param {string} userId */
  async cancelBuild(buildId, userId) {
    this.getBuild(buildId, userId);
    const result = await this.engine.cancel(buildId, userId);
    if (!result.ok) {
      if (result.code === 'ALREADY_FINISHED') throw new ApiError(409, 'BUILD_ALREADY_FINISHED', `Build already finished (${result.status})`);
      if (result.code === 'FORBIDDEN') throw new ApiError(403, 'FORBIDDEN', 'This build belongs to another account');
      throw new ApiError(404, 'BUILD_NOT_FOUND', 'Build not found');
    }
    return { ok: true, status: 'cancelled' };
  }

  // ------------------------------------------------------------------
  // Packages
  // ------------------------------------------------------------------

  /** @param {string} userId @param {{ appId?: string, projectId?: string }} [filters] */
  listPackages(userId, filters = {}) {
    return this.store
      .find('packages', (/** @type {any} */ p) => p.userId === userId && (!filters.appId || p.appId === filters.appId) && (!filters.projectId || p.projectId === filters.projectId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(packageSummary);
  }

  /**
   * @param {string} packageId
   * @param {{ userId?: string|null, requireOwner?: boolean }} [opts]
   */
  getPackage(packageId, opts = {}) {
    const record = this.store.get('packages', packageId);
    if (!record) throw new ApiError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
    if (opts.requireOwner !== false && record.userId !== opts.userId) throw new ApiError(403, 'FORBIDDEN', 'This package belongs to another account');
    return record;
  }

  /** @param {string} appId */
  listAppVersions(appId) {
    const packages = this.store.find('packages', (/** @type {any} */ p) => p.appId === appId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return {
      appId,
      versions: packages.map((p) => ({ version: p.version, packageId: p.id, createdAt: p.createdAt, bytes: p.artifactBytes, digest: p.digest, access: p.access })),
      latest: packages[0] ? { version: packages[0].version, packageId: packages[0].id, url: packages[0].entryUrl ?? packages[0].runtimeUrl } : null,
    };
  }

  /**
   * @param {string} packageId
   * @param {string} userId
   */
  downloadPackage(packageId, userId) {
    const record = this.getPackage(packageId, { userId });
    if (!fs.existsSync(record.artifactPath)) {
      throw new ApiError(410, 'ARTIFACT_MISSING', 'The artifact file is no longer on this server; re-run the build');
    }
    const buffer = fs.readFileSync(record.artifactPath);
    // Re-verify before serving: never hand out a corrupted artifact.
    const pkg = readApexPackage(buffer);
    return {
      buffer,
      filename: `${record.appId}-${record.version}.apx`,
      digest: record.digest,
      header: pkg.header,
      signature: pkg.verification.signature,
    };
  }

  /**
   * @param {string} packageId
   * @param {string} userId
   */
  getPackageDetails(packageId, userId) {
    const record = this.getPackage(packageId, { userId });
    let inspection = null;
    if (fs.existsSync(record.artifactPath)) {
      try {
        inspection = inspectPackage(fs.readFileSync(record.artifactPath));
      } catch (err) {
        inspection = { error: (err && /** @type {Error} */ (err).message) || String(err) };
      }
    }
    return {
      ...packageSummary(record),
      header: record.header,
      integrity: record.integrity,
      manifest: record.manifest,
      entries: record.entries,
      detection: record.detection,
      compiler: record.compiler,
      cloud: record.cloud,
      stats: record.stats,
      signature: record.signature,
      deployments: (record.deployments ?? []).map((/** @type {string} */ id) => deploymentSummary(this.store.get('deployments', id))).filter(Boolean),
      inspection,
    };
  }

  /**
   * Owner download of the package's source bundle (the compiled modules that
   * the endpoint stubs in the .apx resolve against).
   * @param {string} packageId
   * @param {string} userId
   */
  async downloadSourceBundle(packageId, userId) {
    const record = this.getPackage(packageId, { userId });
    let buffer = null;
    if (record.sourceBundlePath && fs.existsSync(record.sourceBundlePath)) {
      buffer = fs.readFileSync(record.sourceBundlePath);
    } else if (this.storageRouter) {
      const key = `source-bundles/${record.appId}/${record.id}.json`;
      const fetched = await this.storageRouter.getSource(key);
      if (fetched.ok && fetched.buffer) buffer = fetched.buffer;
    }
    if (!buffer) {
      throw new ApiError(410, 'SOURCE_BUNDLE_MISSING', 'The source bundle is no longer available on this server or its storage backend');
    }
    return {
      buffer,
      filename: `${record.appId}-${record.version}.source-bundle.json`,
      digest: `sha256:${sha256Hex(buffer)}`,
    };
  }

  /**
   * @param {string} packageId
   * @param {string} userId
   */
  async deletePackage(packageId, userId) {
    const record = this.getPackage(packageId, { userId });
    this.artifactStore.removeAll(packageId);
    try {
      if (record.artifactPath && fs.existsSync(record.artifactPath)) fs.rmSync(record.artifactPath, { force: true });
    } catch {
      /* best effort */
    }
    await this.store.transaction(() => {
      for (const deploymentId of record.deployments ?? []) this.store.delete('deployments', deploymentId);
      this.store.delete('packages', packageId);
      return true;
    });
    return { ok: true, packageId };
  }

  // ------------------------------------------------------------------
  // Deployments
  // ------------------------------------------------------------------

  /**
   * Create (or re-create) a deployment for an existing package.
   * @param {string} packageId
   * @param {string} userId
   * @param {{ access?: string }} [opts]
   */
  async deployPackage(packageId, userId, opts = {}) {
    const record = this.getPackage(packageId, { userId });
    const access = opts.access ?? record.access ?? 'private';
    if (!['private', 'authenticated', 'public'].includes(access)) {
      throw new ApiError(400, 'INVALID_ACCESS', 'access must be private, authenticated or public');
    }
    const runtimeUrl = `${this.config.server.publicUrl}/runtime/${encodeURIComponent(record.appId)}`;
    const deployment = await this.cloud.createDeployment({
      appId: record.appId,
      packageId,
      access,
      runtimeUrl,
      metadata: { digest: record.digest, version: record.version },
    });
    const token =
      access === 'private'
        ? issueRuntimeToken('x', { secret: this.config.auth.jwtSecret, appId: record.appId, packageId, expiresInSeconds: 30 * 24 * 60 * 60 })
        : null;
    const deploymentRecord = {
      id: deployment.deploymentId ?? newId('dep'),
      userId,
      projectId: record.projectId,
      packageId,
      appId: record.appId,
      appName: record.appName,
      version: record.version,
      access,
      url: deployment.url ?? runtimeUrl,
      localRuntimeUrl: runtimeUrl,
      cloudRuntimeUrl: deployment.cloudRuntimeUrl ?? null,
      provider: deployment.provider ?? 'local',
      status: deployment.ok === false ? 'degraded' : 'active',
      note: deployment.note ?? null,
      error: deployment.error ?? null,
      runtimeToken: token,
      createdAt: new Date().toISOString(),
      buildId: record.buildId,
    };
    await this.store.transaction(() => {
      this.store.set('deployments', deploymentRecord.id, deploymentRecord);
      record.deployments = [...new Set([...(record.deployments ?? []), deploymentRecord.id])];
      record.access = access;
      record.runtimeUrl = runtimeUrl;
      record.entryUrl = token ? `${runtimeUrl}?token=${token}` : runtimeUrl;
      this.store.set('packages', packageId, record);
      return true;
    });
    return deploymentSummary(deploymentRecord);
  }

  /** @param {string} userId */
  listDeployments(userId) {
    return this.store.find('deployments', (/** @type {any} */ d) => d.userId === userId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(deploymentSummary);
  }

  /** @param {string} deploymentId @param {string} userId */
  getDeployment(deploymentId, userId) {
    const record = this.store.get('deployments', deploymentId);
    if (!record) throw new ApiError(404, 'DEPLOYMENT_NOT_FOUND', 'Deployment not found');
    if (record.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'This deployment belongs to another account');
    return deploymentSummary(record);
  }

  /** @param {string} appId */
  latestDeploymentForApp(appId) {
    const deployments = this.store
      .find('deployments', (/** @type {any} */ d) => d.appId === appId && d.status === 'active')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return deployments[0] ?? null;
  }

  /**
   * Access-controlled runtime package fetch.
   * @param {string} appId
   * @param {{ token?: string|null, viewer?: { id: string } | null, version?: string|null }} ctx
   */
  resolveRuntimePackage(appId, ctx) {
    const candidates = this.store.find('packages', (/** @type {any} */ p) => p.appId === appId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (candidates.length === 0) throw new ApiError(404, 'APP_NOT_FOUND', `No package is published for application "${appId}"`);
    const selected = ctx.version ? candidates.find((c) => c.version === ctx.version) : candidates[0];
    if (!selected) throw new ApiError(404, 'VERSION_NOT_FOUND', `Version "${ctx.version}" is not published for "${appId}"`);

    const access = selected.access ?? 'private';
    if (access === 'private') {
      const tokenOk = ctx.token
        ? verifyRuntimeToken(ctx.token, this.config.auth.jwtSecret, { appId }).valid
        : false;
      const isOwner = ctx.viewer && selected.userId === ctx.viewer.id;
      if (!tokenOk && !isOwner) {
        throw new ApiError(401, 'RUNTIME_ACCESS_DENIED', 'This package is private: supply ?token=<runtime token> or authenticate as the owner');
      }
    } else if (access === 'authenticated' && !ctx.viewer) {
      throw new ApiError(401, 'RUNTIME_ACCESS_DENIED', 'This package requires an authenticated caller');
    }

    if (!fs.existsSync(selected.artifactPath)) {
      throw new ApiError(410, 'ARTIFACT_MISSING', 'The package artifact is no longer available on this server');
    }
    const buffer = fs.readFileSync(selected.artifactPath);
    const pkg = readApexPackage(buffer);
    return { record: selected, buffer, header: pkg.header, entries: pkg.entries.length, manifestAml: pkg.manifestAml };
  }

  /**
   * Access-controlled source bundle fetch (endpoint stubs resolve against this).
   * @param {string} appId
   * @param {{ token?: string|null, viewer?: { id: string } | null, version?: string|null }} ctx
   */
  async resolveRuntimeSourceBundle(appId, ctx) {
    const candidates = this.store.find('packages', (/** @type {any} */ p) => p.appId === appId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (candidates.length === 0) throw new ApiError(404, 'APP_NOT_FOUND', `No package is published for application "${appId}"`);
    const selected = ctx.version ? candidates.find((c) => c.version === ctx.version) : candidates[0];
    if (!selected) throw new ApiError(404, 'VERSION_NOT_FOUND', `Version "${ctx.version}" is not published for "${appId}"`);

    const access = selected.access ?? 'private';
    if (access === 'private') {
      const tokenOk = ctx.token ? verifyRuntimeToken(ctx.token, this.config.auth.jwtSecret, { appId }).valid : false;
      const isOwner = ctx.viewer && selected.userId === ctx.viewer.id;
      if (!tokenOk && !isOwner) throw new ApiError(401, 'RUNTIME_ACCESS_DENIED', 'This package is private: supply ?token=<runtime token>');
    } else if (access === 'authenticated' && !ctx.viewer) {
      throw new ApiError(401, 'RUNTIME_ACCESS_DENIED', 'This package requires an authenticated caller');
    }
    const bundlePath = selected.sourceBundlePath;
    if (bundlePath && fs.existsSync(bundlePath)) {
      return { record: selected, buffer: fs.readFileSync(bundlePath) };
    }
    // Fall back to the configured storage backend (Cloudflare/custom/APEX CLOUD).
    const router = this.storageRouter;
    if (router) {
      const key = `source-bundles/${selected.appId}/${selected.id}.json`;
      const fetched = await router.getSource(key);
      if (fetched.ok && fetched.buffer) {
        return { record: selected, buffer: fetched.buffer };
      }
    }
    throw new ApiError(410, 'SOURCE_BUNDLE_MISSING', 'The source bundle is no longer available on this server or its storage backend');
  }

  // ------------------------------------------------------------------
  // System
  // ------------------------------------------------------------------

  async capabilities() {
    const cloud = await this.cloud.probe({ force: false });
    let accounts = null;
    if (this.auth.accounts) {
      try {
        accounts = await this.auth.accounts.capabilities();
      } catch (err) {
        accounts = { baseUrl: this.config.auth.accountsUrl, error: (err && /** @type {any} */ (err).message) || String(err) };
      }
    }
    return {
      service: 'apex-package',
      version: '1.0.0',
      runtimeVersion: '1.0.0',
      formats: {
        modules: ['.ajs', '.ats'],
        resources: ['.AML', '.ajson', '.awasm', '.alib', '.dev'],
        packages: ['.apx'],
      },
      capabilities: CAPABILITIES,
      targets: TARGETS,
      compilers: compilerCapabilities(),
      limits: describeLimits(resolveLimits(this.config.limits)),
      cloud: {
        baseUrl: cloud.baseUrl,
        health: cloud.health,
        cloudPackageApi: cloud.cloudPackageApi,
        packageApi: cloud.packageApi,
        packageApiState: cloud.packageApiState,
        r2: cloud.r2,
        bucket: cloud.bucket,
        authenticated: cloud.authenticated,
        authMethod: cloud.authMethod,
        storageMode: cloud.storageMode,
        notes: cloud.notes,
        endpoints: cloud.endpoints,
        checkedAt: cloud.checkedAt,
      },
      auth: {
        mode: this.config.auth.accountsUrl ? 'apex-accounts' : 'standalone',
        accountsUrl: this.config.auth.accountsUrl || null,
        accounts,
        allowAnonymous: this.config.auth.allowAnonymous,
      },
      signing: { keyId: this.config.signing.keyId, algorithm: 'ed25519' },
      mcp: {
        endpoint: `${this.config.server.publicUrl}/mcp`,
        transport: 'streamable-http (JSON-RPC 2.0)',
        secretConfigured: Boolean(this.config.auth.apiSecret),
        secretEnv: 'APEX_API_SECRET',
        stdioBridge: 'bin/apex-mcp.js',
        tools: [...MCP_TOOL_NAMES],
      },
    };
  }
}

/** @param {any} build */
export function buildSummary(build) {
  if (!build) return null;
  return {
    id: build.id,
    status: build.status,
    language: build.language,
    compiler: build.compiler,
    pipeline: build.pipeline ?? null,
    projectId: build.projectId,
    uploadId: build.uploadId,
    packageId: build.packageId ?? null,
    createdAt: build.createdAt,
    startedAt: build.startedAt,
    completedAt: build.completedAt,
    error: build.error,
    package: build.package ?? null,
    deployment: build.deployment ?? null,
    stats: build.stats ?? null,
    logCount: build.logs?.length ?? 0,
  };
}

/** @param {any} record */
export function packageSummary(record) {
  if (!record) return null;
  return {
    packageId: record.id,
    appId: record.appId,
    appName: record.appName,
    version: record.version,
    runtimeVersion: record.runtimeVersion,
    entry: record.entry,
    access: record.access,
    bytes: record.artifactBytes,
    digest: record.digest,
    createdAt: record.createdAt,
    buildId: record.buildId,
    projectId: record.projectId,
    downloadUrl: `/api/packages/${record.id}/download`,
    sourceBundleUrl: `/api/packages/${record.id}/source-bundle`,
    runtimeUrl: record.runtimeUrl ?? null,
    entryUrl: record.entryUrl ?? null,
    cloud: record.cloud ?? null,
    signed: Boolean(record.signature),
    keyId: record.signature?.keyId ?? null,
  };
}

/** @param {any} deployment */
export function deploymentSummary(deployment) {
  if (!deployment) return null;
  return {
    id: deployment.id,
    packageId: deployment.packageId,
    appId: deployment.appId,
    appName: deployment.appName,
    version: deployment.version,
    access: deployment.access,
    status: deployment.status,
    url: deployment.url,
    localRuntimeUrl: deployment.localRuntimeUrl,
    cloudRuntimeUrl: deployment.cloudRuntimeUrl,
    provider: deployment.provider,
    note: deployment.note ?? null,
    error: deployment.error ?? null,
    createdAt: deployment.createdAt,
    runtimeToken: deployment.runtimeToken ?? null,
  };
}

/** @param {any} upload */
export function publicUpload(upload) {
  return {
    id: upload.id,
    projectId: upload.projectId,
    filename: upload.filename,
    bytes: upload.bytes,
    sha256: upload.sha256,
    createdAt: upload.createdAt,
    cloudSync: upload.cloudSync,
    buildId: upload.buildId ?? null,
  };
}

/** @param {string|undefined} filename */
function guessProjectName(filename) {
  if (!filename) return 'APEX Project';
  return filename.replace(/\.zip$/i, '').replace(/[-_]+/g, ' ').slice(0, 80) || 'APEX Project';
}
