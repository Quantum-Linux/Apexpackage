/**
 * api/server.js — APEX PACKAGE HTTP API + developer dashboard host.
 *
 * Routes are declared in one table so the API surface is auditable at a glance.
 * Every route that touches user data requires authentication and checks
 * ownership in the service layer.
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { loadConfig } from '../config/index.js';
import { FileStore } from '../storage/file-store.js';
import { LocalArtifactStore } from '../storage/local-artifact-store.js';
import { createApexCloudAdapter } from '../cloud-adapter/index.js';
import { BuildEngine } from '../build-engine/engine.js';
import { AuthService } from './auth.js';
import { ApexPackageService } from './service.js';
import { ApiError, sendJson, sendBuffer, parseRequest, serveStatic, RateLimiter, clientIp } from './http.js';
import { handleMcpHttp } from '../mcp/server.js';

const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard');

/**
 * @typedef {object} AppContext
 * @property {import('../config/index.js').ApexConfig} config
 * @property {FileStore} store
 * @property {LocalArtifactStore} artifactStore
 * @property {ApexPackageService} service
 * @property {AuthService} auth
 * @property {{ login: RateLimiter, upload: RateLimiter }} rateLimiters
 * @property {(m: string) => void} logger
 */

/**
 * Build the full application (config, stores, cloud adapter, engine, service).
 * @param {{ config?: import('../config/index.js').ApexConfig, logger?: (m: string) => void, cloud?: any }} [opts]
 * @returns {Promise<AppContext>}
 */
export async function createApp(opts = {}) {
  const config = opts.config ?? loadConfig();
  const logger = opts.logger ?? ((m) => console.log(m));

  const store = new FileStore({ dir: config.server.dataDir });
  const artifactStore = new LocalArtifactStore({ dir: path.join(config.server.artifactDir, 'store') });
  const cloud = opts.cloud ?? createApexCloudAdapter(config, { log: logger });
  const { createStorageRouter } = await import('../cloud-adapter/storage-router.js');
  const storageRouter = opts.storageRouter ?? createStorageRouter(config, { log: logger });
  const engine = new BuildEngine({ config, store, artifactStore, cloud, storageRouter, logger });
  const auth = new AuthService({ store, config });
  const service = new ApexPackageService({ config, store, artifactStore, cloud, storageRouter, engine, auth, logger });

  await auth.bootstrap();
  await engine.recover();

  // Shared limiters: HTTP uploads and the MCP build tool count against the same bucket.
  const rateLimiters = {
    login: new RateLimiter({ windowMs: 60_000, max: 20 }),
    upload: new RateLimiter({ windowMs: 60_000, max: 30 }),
  };

  return { config, store, artifactStore, service, auth, engine, cloud, storageRouter, rateLimiters, logger };
}

/**
 * @param {AppContext} ctx
 * @returns {import('node:http').Server}
 */
export function createServer(ctx) {
  const { config, service, auth, logger } = ctx;
  const { login: loginLimiter, upload: uploadLimiter } = ctx.rateLimiters;

  /** @param {import('node:http').IncomingMessage} req */
  const cors = (req) => {
    const origin = String(req.headers.origin ?? '');
    if (!origin) return {};
    // Same-origin dashboard plus explicit allowlist; no wildcard with credentials.
    if (origin === config.server.publicUrl || origin === `http://localhost:${config.server.port}` || origin === `http://127.0.0.1:${config.server.port}`) {
      return { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'origin' };
    }
    return {};
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const route = `${req.method} ${url.pathname}`;
    const started = Date.now();

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...cors(req),
          'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
          'access-control-allow-headers': 'authorization,content-type,x-api-key,mcp-session-id,mcp-protocol-version',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }

      const handled = await routeRequest({ req, res, url, ctx });
      if (!handled) {
        if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
          if (serveStatic(DASHBOARD_DIR, url.pathname, res)) return;
        }
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No route for ${route}` } });
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 500;
      const code = err instanceof ApiError ? err.code : /** @type {any} */ (err)?.code ?? 'INTERNAL_ERROR';
      const message = (err && /** @type {Error} */ (err).message) || 'Internal error';
      if (status >= 500) logger(`[api] ${route} → ${status} ${code}: ${message}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, status, {
        error: {
          code,
          message,
          ...(err instanceof ApiError && Object.keys(err.details).length ? { details: err.details } : {}),
        },
      });
    } finally {
      logger(`[api] ${route} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  /**
   * @param {{ req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL, ctx: AppContext }} args
   * @returns {Promise<boolean>}
   */
  async function routeRequest({ req, res, url, ctx }) {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    const maxBody = config.limits.maxUploadBytes + 1024 * 1024;

    // ---------------- system ----------------
    if (method === 'GET' && (pathname === '/api/system/health' || pathname === '/health')) {
      const cloudHealth = await ctx.cloud.health();
      sendJson(res, 200, {
        ok: true,
        service: 'apex-package',
        version: '1.0.0',
        uptimeSeconds: Math.round(process.uptime()),
        cloud: { baseUrl: ctx.cloud.baseUrl, reachable: cloudHealth.ok, detail: cloudHealth.ok ? cloudHealth.body : cloudHealth.error },
      });
      return true;
    }
    if (method === 'GET' && pathname === '/api/system/capabilities') {
      sendJson(res, 200, await service.capabilities());
      return true;
    }
    if (method === 'GET' && pathname === '/api/system/cloud') {
      sendJson(res, 200, await ctx.cloud.probe({ force: url.searchParams.get('force') === '1' }));
      return true;
    }

    // ---------------- auth ----------------
    if (method === 'POST' && pathname === '/api/auth/register') {
      const limit = loginLimiter.check(clientIp(req));
      if (!limit.allowed) throw new ApiError(429, 'RATE_LIMITED', 'Too many authentication attempts; try again shortly');
      const { fields } = await parseRequest(req, { maxBytes: 64 * 1024 });
      const result = await auth.register(String(fields.email ?? ''), String(fields.password ?? ''), { name: fields.name ? String(fields.name) : undefined });
      sendJson(res, 201, result);
      return true;
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      const limit = loginLimiter.check(clientIp(req));
      if (!limit.allowed) throw new ApiError(429, 'RATE_LIMITED', 'Too many authentication attempts; try again shortly');
      const { fields } = await parseRequest(req, { maxBytes: 64 * 1024 });
      const result = await auth.login(String(fields.email ?? ''), String(fields.password ?? ''));
      sendJson(res, 200, result);
      return true;
    }
    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { user, apiKeys: auth.listApiKeys(user.id) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/auth/api-keys') {
      const user = await auth.requireUser(req);
      const { fields } = await parseRequest(req, { maxBytes: 16 * 1024 });
      const created = await auth.createApiKey(user.id, fields.name ? String(fields.name) : 'api key');
      sendJson(res, 201, created);
      return true;
    }
    if (method === 'GET' && pathname === '/api/auth/api-keys') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { apiKeys: auth.listApiKeys(user.id) });
      return true;
    }
    const keyDeleteMatch = /^\/api\/auth\/api-keys\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && keyDeleteMatch) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, await auth.revokeApiKey(decodeURIComponent(keyDeleteMatch[1]), user.id));
      return true;
    }

    // ---------------- projects ----------------
    if (method === 'POST' && pathname === '/api/projects') {
      const user = await auth.requireUser(req);
      const { fields } = await parseRequest(req, { maxBytes: 64 * 1024 });
      sendJson(res, 201, await service.createProject(user.id, { name: fields.name, appId: fields.appId }));
      return true;
    }
    if (method === 'GET' && pathname === '/api/projects') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { projects: service.listProjects(user.id) });
      return true;
    }

    // ---------------- uploads ----------------
    if (method === 'POST' && (pathname === '/api/uploads' || pathname === '/api/package/upload')) {
      const user = await auth.requireUser(req);
      const limit = uploadLimiter.check(`${user.id}:${clientIp(req)}`);
      if (!limit.allowed) throw new ApiError(429, 'RATE_LIMITED', 'Too many uploads; try again shortly');
      const { fields, files } = await parseRequest(req, { maxBytes: maxBody });
      const file = files.file ?? files.project ?? files['zip'];
      if (!file) throw new ApiError(400, 'FILE_REQUIRED', 'Attach the project archive as the "file" field (multipart/form-data)');
      const result = await service.uploadProject(user.id, {
        buffer: file.data,
        filename: fields.filename ? String(fields.filename) : file.filename,
        projectId: fields.projectId ? String(fields.projectId) : undefined,
        projectName: fields.projectName ? String(fields.projectName) : fields.name ? String(fields.name) : undefined,
        appId: fields.appId ? String(fields.appId) : undefined,
        autoBuild: fields.autoBuild !== 'false',
      });
      sendJson(res, 201, result);
      return true;
    }

    // ---------------- builds ----------------
    if (method === 'POST' && (pathname === '/api/builds' || pathname === '/api/package/build')) {
      const user = await auth.requireUser(req);
      const { fields } = await parseRequest(req, { maxBytes: 256 * 1024 });
      if (!fields.uploadId) throw new ApiError(400, 'UPLOAD_ID_REQUIRED', 'uploadId is required');
      const build = await service.startBuild(user.id, {
        uploadId: String(fields.uploadId),
        appInfo: { name: fields.name ? String(fields.name) : undefined, appId: fields.appId ? String(fields.appId) : undefined, access: fields.access ? String(fields.access) : undefined },
        options: fields.options && typeof fields.options === 'object' ? fields.options : {},
      });
      sendJson(res, 202, { build: { id: build.id, status: build.status } });
      return true;
    }
    if (method === 'GET' && pathname === '/api/builds') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, {
        builds: service.listBuilds(user.id, {
          projectId: url.searchParams.get('projectId') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
        }),
      });
      return true;
    }
    const buildMatch = /^\/api\/(?:builds|package\/build)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && buildMatch) {
      const user = await auth.requireUser(req);
      const build = service.getBuild(decodeURIComponent(buildMatch[1]), user.id);
      sendJson(res, 200, { build: { ...build, logs: build.logs.slice(-100) } });
      return true;
    }
    const buildLogsMatch = /^\/api\/builds\/([^/]+)\/logs$/.exec(pathname);
    if (method === 'GET' && buildLogsMatch) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, service.getBuildLogs(decodeURIComponent(buildLogsMatch[1]), user.id, { after: Number(url.searchParams.get('after') ?? 0) }));
      return true;
    }
    const buildCancelMatch = /^\/api\/builds\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && buildCancelMatch) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, await service.cancelBuild(decodeURIComponent(buildCancelMatch[1]), user.id));
      return true;
    }

    // ---------------- packages ----------------
    if (method === 'GET' && pathname === '/api/packages') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { packages: service.listPackages(user.id, { appId: url.searchParams.get('appId') ?? undefined, projectId: url.searchParams.get('projectId') ?? undefined }) });
      return true;
    }
    const pkgDownloadMatch = /^\/api\/packages\/([^/]+)\/download$/.exec(pathname);
    if (method === 'GET' && pkgDownloadMatch) {
      const user = await auth.requireUser(req);
      const result = service.downloadPackage(decodeURIComponent(pkgDownloadMatch[1]), user.id);
      sendBuffer(res, 200, result.buffer, {
        'content-type': 'application/vnd.apx.package',
        'content-disposition': `attachment; filename="${result.filename}"`,
        'x-apex-package-digest': result.digest,
        'x-apex-package-signature': result.signature?.valid ? 'valid' : 'unverified',
      });
      return true;
    }
    const pkgBundleMatch = /^\/api\/packages\/([^/]+)\/source-bundle$/.exec(pathname);
    if (method === 'GET' && pkgBundleMatch) {
      const user = await auth.requireUser(req);
      const result = await service.downloadSourceBundle(decodeURIComponent(pkgBundleMatch[1]), user.id);
      sendBuffer(res, 200, result.buffer, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${result.filename}"`,
        'x-apex-source-bundle-digest': result.digest,
      });
      return true;
    }
    const pkgDeployMatch = /^\/api\/packages\/([^/]+)\/deploy$/.exec(pathname);
    if (method === 'POST' && pkgDeployMatch) {
      const user = await auth.requireUser(req);
      const { fields } = await parseRequest(req, { maxBytes: 16 * 1024 });
      const deployment = await service.deployPackage(decodeURIComponent(pkgDeployMatch[1]), user.id, { access: fields.access ? String(fields.access) : undefined });
      sendJson(res, 201, { deployment });
      return true;
    }
    const pkgMatch = /^\/api\/(?:packages|package)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && pkgMatch && !['build', 'upload', 'artifacts', 'deploy'].includes(pkgMatch[1])) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { package: service.getPackageDetails(decodeURIComponent(pkgMatch[1]), user.id) });
      return true;
    }
    if (method === 'DELETE' && pkgMatch) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, await service.deletePackage(decodeURIComponent(pkgMatch[1]), user.id));
      return true;
    }
    const versionsMatch = /^\/api\/apps\/([^/]+)\/versions$/.exec(pathname);
    if (method === 'GET' && versionsMatch) {
      await auth.requireUser(req);
      sendJson(res, 200, service.listAppVersions(decodeURIComponent(versionsMatch[1])));
      return true;
    }

    // ---------------- deployments ----------------
    if (method === 'POST' && pathname === '/api/package/deploy') {
      const user = await auth.requireUser(req);
      const { fields } = await parseRequest(req, { maxBytes: 16 * 1024 });
      if (!fields.packageId) throw new ApiError(400, 'PACKAGE_ID_REQUIRED', 'packageId is required');
      const deployment = await service.deployPackage(String(fields.packageId), user.id, { access: fields.access ? String(fields.access) : undefined });
      sendJson(res, 201, { deployment });
      return true;
    }
    if (method === 'GET' && pathname === '/api/deployments') {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { deployments: service.listDeployments(user.id) });
      return true;
    }
    const deploymentMatch = /^\/api\/deployments\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && deploymentMatch) {
      const user = await auth.requireUser(req);
      sendJson(res, 200, { deployment: service.getDeployment(decodeURIComponent(deploymentMatch[1]), user.id) });
      return true;
    }

    // ---------------- MCP (AI clients) ----------------
    if (pathname === '/mcp' || pathname === '/mcp/') {
      return handleMcpHttp({ req, res, ctx });
    }

    // ---------------- runtime (public, access controlled per package) -------
    const runtimeMetaMatch = /^\/api\/runtime\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && runtimeMetaMatch) {
      const resolved = await resolveRuntime({ req, appId: decodeURIComponent(runtimeMetaMatch[1]), url, ctx });
      sendJson(res, 200, {
        appId: resolved.header.appId,
        appName: resolved.header.appName,
        version: resolved.header.appVersion,
        packageId: resolved.header.packageId,
        runtimeVersion: resolved.header.runtimeVersion,
        entry: resolved.header.entry,
        target: resolved.header.target,
        capabilities: resolved.header.capabilities,
        access: resolved.record.access,
        digest: resolved.record.digest,
        signature: { algorithm: 'ed25519', keyId: resolved.header.signature?.keyId ?? null, publicKey: resolved.header.signature?.publicKey ?? null },
        packageUrl: `${config.server.publicUrl}/runtime/${encodeURIComponent(resolved.header.appId)}/package${url.searchParams.get('token') ? `?token=${encodeURIComponent(String(url.searchParams.get('token')))}` : ''}`,
        entries: resolved.entries,
        deployedAt: resolved.record.createdAt,
      });
      return true;
    }
    const runtimePkgMatch = /^\/runtime\/([^/]+)\/package$/.exec(pathname);
    if (method === 'GET' && runtimePkgMatch) {
      const resolved = await resolveRuntime({ req, appId: decodeURIComponent(runtimePkgMatch[1]), url, ctx });
      sendBuffer(res, 200, resolved.buffer, {
        'content-type': 'application/vnd.apx.package',
        'x-apex-package-id': resolved.header.packageId,
        'x-apex-package-digest': resolved.record.digest,
        'x-apex-runtime-version': resolved.header.runtimeVersion,
        'cache-control': 'private, max-age=60',
      });
      return true;
    }
    const runtimeBundleMatch = /^\/runtime\/([^/]+)\/source-bundle$/.exec(pathname);
    if (method === 'GET' && runtimeBundleMatch) {
      const appId = decodeURIComponent(runtimeBundleMatch[1]);
      const token = url.searchParams.get('token') ?? null;
      let viewer = null;
      try { viewer = (await auth.resolveRequest(req)).user; } catch { viewer = null; }
      const resolved = await ctx.service.resolveRuntimeSourceBundle(appId, { token, viewer });
      sendBuffer(res, 200, resolved.buffer, {
        'content-type': 'application/json',
        'cache-control': 'private, max-age=60',
      });
      return true;
    }
    // Canonical runtime URL: /runtime/<appId> returns the metadata document and
    // redirects package fetches to /runtime/<appId>/package.
    const runtimeRootMatch = /^\/runtime\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && runtimeRootMatch) {
      const appId = decodeURIComponent(runtimeRootMatch[1]);
      const acceptsPackage = String(req.headers.accept ?? '').includes('application/vnd.apx.package');
      if (acceptsPackage) {
        const resolved = await resolveRuntime({ req, appId, url, ctx });
        sendBuffer(res, 200, resolved.buffer, {
          'content-type': 'application/vnd.apx.package',
          'x-apex-package-id': resolved.header.packageId,
          'x-apex-package-digest': resolved.record.digest,
        });
        return true;
      }
      const resolved = await resolveRuntime({ req, appId, url, ctx });
      sendJson(res, 200, {
        appId: resolved.header.appId,
        appName: resolved.header.appName,
        version: resolved.header.appVersion,
        packageId: resolved.header.packageId,
        runtimeVersion: resolved.header.runtimeVersion,
        entry: resolved.header.entry,
        target: resolved.header.target,
        access: resolved.record.access,
        digest: resolved.record.digest,
        packageUrl: `${config.server.publicUrl}/runtime/${encodeURIComponent(appId)}/package`,
        signature: { algorithm: 'ed25519', keyId: resolved.header.signature?.keyId ?? null, publicKey: resolved.header.signature?.publicKey ?? null },
      });
      return true;
    }

    return false;
  }

  /**
   * @param {{ req: import('node:http').IncomingMessage, appId: string, url: URL, ctx: AppContext }} args
   */
  async function resolveRuntime({ req, appId, url, ctx }) {
    let viewer = null;
    try {
      const resolved = await auth.resolveRequest(req);
      viewer = resolved.user;
    } catch {
      viewer = null;
    }
    const token = url.searchParams.get('token') ?? (typeof req.headers['x-apex-runtime-token'] === 'string' ? String(req.headers['x-apex-runtime-token']) : null);
    return service.resolveRuntimePackage(appId, { token, viewer, version: url.searchParams.get('version') });
  }

  return server;
}

/**
 * Start the service (used by the CLI).
 * @param {{ config?: import('../config/index.js').ApexConfig, port?: number, host?: string }} [opts]
 */
export async function startServer(opts = {}) {
  const ctx = await createApp({ config: opts.config });
  const server = createServer(ctx);
  const port = opts.port ?? ctx.config.server.port;
  const host = opts.host ?? ctx.config.server.host;
  await new Promise((resolve) => server.listen(port, host, () => resolve(undefined)));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  ctx.logger(`[apex-package] listening on http://${host}:${actualPort}`);
  ctx.logger(`[apex-package] dashboard: ${ctx.config.server.publicUrl}/`);
  const caps = await ctx.cloud.probe();
  ctx.logger(`[apex-package] APEX CLOUD: ${caps.baseUrl} (health=${caps.health} packageApi=${caps.packageApiState} storage=${caps.storageMode})`);
  for (const note of caps.notes) ctx.logger(`[apex-package] cloud note: ${note}`);
  return { server, ctx, port: actualPort };
}
