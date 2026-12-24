/**
 * mcp/tools.js — MCP tool definitions and handlers.
 *
 * Every tool calls the same service methods as the HTTP API and dashboard, so
 * an AI client gets the real build/sign/download path (forked worker, Ed25519
 * signature, endpoint-only .apx plus source bundle). No shortcuts.
 */
import { ApiError } from '../api/http.js';

/** @typedef {{ ctx: any, user: { id: string, email: string }, name: string, args: Record<string, any>, clientIp?: string }} ToolContext */

const zipBase64Description =
  'The project ZIP file, base64 encoded. A data: URL prefix is accepted. Use the apex-package CLI `sign` command or the dashboard for larger files.';

export const MCP_TOOLS = [
  {
    name: 'apex_build_package',
    description:
      'Upload a project ZIP, run the full APEX build pipeline (detect, compile, transform, package), sign the .apx with Ed25519 and return the package details. Waits for the build to finish unless it exceeds wait_seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        zip_base64: { type: 'string', description: zipBase64Description },
        filename: { type: 'string', description: 'Original ZIP filename, for example my-app.zip' },
        project_name: { type: 'string', description: 'Project name shown in the dashboard' },
        app_id: { type: 'string', description: 'Application id override, for example com.example.app' },
        wait_seconds: { type: 'number', description: 'How long to wait for the build (1-300, default 120)' },
      },
      required: ['zip_base64'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_list_builds',
    description: 'List recent builds for the authenticated account.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status (queued, completed, failed, cancelled)' },
        project_id: { type: 'string', description: 'Filter by project id' },
        limit: { type: 'number', description: 'Maximum number of builds (1-200, default 25)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'apex_get_build',
    description: 'Get one build with its status, error and the tail of the build log.',
    inputSchema: {
      type: 'object',
      properties: {
        build_id: { type: 'string', description: 'Build id returned by apex_build_package or apex_list_builds' },
        log_lines: { type: 'number', description: 'Number of last log lines to return (default 40, max 500)' },
      },
      required: ['build_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_list_packages',
    description: 'List signed packages owned by the authenticated account.',
    inputSchema: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'Filter by application id' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'apex_get_package',
    description: 'Get full details for one package: manifest, entries, signature, digest, cloud status and deployment URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        package_id: { type: 'string', description: 'Package id returned by apex_build_package or apex_list_packages' },
      },
      required: ['package_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_download_package',
    description: 'Download the signed .apx artifact for a package as base64, with its filename, digest and signature status.',
    inputSchema: {
      type: 'object',
      properties: {
        package_id: { type: 'string', description: 'Package id' },
      },
      required: ['package_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_download_source_bundle',
    description: 'Download the source bundle (source-bundle.json) for a package. It holds the compiled modules that the .apx endpoint stubs resolve against.',
    inputSchema: {
      type: 'object',
      properties: {
        package_id: { type: 'string', description: 'Package id' },
      },
      required: ['package_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_deploy_package',
    description: 'Create or refresh the runtime deployment for a package. access can be private, authenticated or public.',
    inputSchema: {
      type: 'object',
      properties: {
        package_id: { type: 'string', description: 'Package id' },
        access: { type: 'string', enum: ['private', 'authenticated', 'public'], description: 'Who may load the runtime package' },
      },
      required: ['package_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_runtime_info',
    description: 'Get the runtime metadata and URLs for a published application (alias of the public runtime metadata document).',
    inputSchema: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'Application id, for example com.apexend.sample' },
        version: { type: 'string', description: 'Version to inspect (default: newest)' },
        token: { type: 'string', description: 'Runtime token, needed for private packages when the caller is not the owner' },
      },
      required: ['app_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'apex_capabilities',
    description: 'Report APEX PACKAGE capabilities: compilers, limits, formats, signing key id, cloud storage state and MCP status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const MCP_TOOL_NAMES = MCP_TOOLS.map((tool) => tool.name);

/** @param {unknown} data */
function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

/** @param {Record<string, unknown>} data */
function fail(data) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, ...data }) }], isError: true };
}

/** @param {Record<string, any>} args @param {string} name */
function requireString(args, name) {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'INVALID_ARGUMENT', `${name} is required`);
  }
  return value.trim();
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll the build store until it reaches a terminal state or the wait ends.
 * @param {any} service
 * @param {string} userId
 * @param {string} buildId
 * @param {number} waitMs
 */
async function waitForBuild(service, userId, buildId, waitMs) {
  const deadline = Date.now() + waitMs;
  let build = service.getBuild(buildId, userId);
  while (!['completed', 'failed', 'cancelled'].includes(build.status) && Date.now() < deadline) {
    await sleep(250);
    build = service.getBuild(buildId, userId);
  }
  return build;
}

/** @param {any} build @param {number} [limit] */
function logTail(build, limit = 15) {
  return (build.logs ?? []).slice(-limit).map((/** @type {any} */ entry) => `${entry.level}: ${entry.message}`);
}

/**
 * Decode zip_base64 strictly enough to reject obvious garbage before a build.
 * @param {unknown} value
 */
function decodeZip(value) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'INVALID_ARGUMENT', 'zip_base64 is required');
  let text = value.trim();
  if (text.startsWith('data:')) {
    const comma = text.indexOf(',');
    if (comma !== -1) text = text.slice(comma + 1);
  }
  text = text.replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new ApiError(400, 'INVALID_BASE64', 'zip_base64 is not valid base64');
  }
  const buffer = Buffer.from(text, 'base64');
  if (!buffer.length) throw new ApiError(400, 'EMPTY_UPLOAD', 'zip_base64 decodes to an empty file');
  return buffer;
}

/**
 * Run one MCP tool.
 * @param {{ ctx: any, user: { id: string, email: string }, name: string, args: Record<string, any>, clientIp?: string }} input
 */
export async function callMcpTool({ ctx, user, name, args, clientIp }) {
  const service = ctx.service;
  const safeArgs = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'apex_build_package': {
      // Same bucket and key format as POST /api/uploads, so both paths share one limit.
      const limiter = ctx.rateLimiters?.upload;
      if (limiter) {
        const limit = limiter.check(`${user.id}:${clientIp ?? 'unknown'}`);
        if (!limit.allowed) throw new ApiError(429, 'RATE_LIMITED', 'Too many uploads; try again shortly');
      }
      const buffer = decodeZip(safeArgs.zip_base64);
      const waitSeconds = Math.min(300, Math.max(1, Number(safeArgs.wait_seconds) || 120));
      const upload = await service.uploadProject(user.id, {
        buffer,
        filename: typeof safeArgs.filename === 'string' && safeArgs.filename.trim() ? safeArgs.filename.trim() : 'project.zip',
        projectName: typeof safeArgs.project_name === 'string' && safeArgs.project_name.trim() ? safeArgs.project_name.trim() : undefined,
        appId: typeof safeArgs.app_id === 'string' && safeArgs.app_id.trim() ? safeArgs.app_id.trim() : undefined,
        autoBuild: true,
      });
      const build = await waitForBuild(service, user.id, upload.build.id, waitSeconds * 1000);
      if (build.status === 'completed' && build.packageId) {
        const pkg = service.getPackageDetails(build.packageId, user.id);
        return ok({
          ok: true,
          build: { id: build.id, status: build.status, language: build.language, compiler: build.compiler },
          package: {
            packageId: pkg.packageId,
            appId: pkg.appId,
            appName: pkg.appName,
            version: pkg.version,
            signed: pkg.signed,
            keyId: pkg.keyId,
            digest: pkg.digest,
            bytes: pkg.bytes,
            access: pkg.access,
            downloadUrl: pkg.downloadUrl,
            sourceBundleUrl: pkg.sourceBundleUrl,
            runtimeUrl: pkg.entryUrl ?? pkg.runtimeUrl ?? null,
            cloud: pkg.cloud,
          },
          logs: logTail(build),
        });
      }
      if (build.status === 'failed' || build.status === 'cancelled') {
        return fail({
          build: { id: build.id, status: build.status, error: build.error },
          logs: logTail(build, 25),
        });
      }
      return ok({
        ok: true,
        pending: true,
        build: { id: build.id, status: build.status },
        message: 'The build is still running. Call apex_get_build with this build_id.',
        logs: logTail(build),
      });
    }

    case 'apex_list_builds': {
      const limit = Math.min(200, Math.max(1, Number(safeArgs.limit) || 25));
      const builds = service.listBuilds(user.id, {
        status: typeof safeArgs.status === 'string' && safeArgs.status ? safeArgs.status : undefined,
        projectId: typeof safeArgs.project_id === 'string' && safeArgs.project_id ? safeArgs.project_id : undefined,
        limit,
      });
      return ok({ ok: true, builds });
    }

    case 'apex_get_build': {
      const buildId = requireString(safeArgs, 'build_id');
      const build = service.getBuild(buildId, user.id);
      const limit = Math.min(500, Math.max(1, Number(safeArgs.log_lines) || 40));
      return ok({
        ok: true,
        build: {
          id: build.id,
          status: build.status,
          language: build.language,
          compiler: build.compiler,
          packageId: build.packageId ?? null,
          error: build.error ?? null,
          createdAt: build.createdAt,
          startedAt: build.startedAt ?? null,
          completedAt: build.completedAt ?? null,
          logs: (build.logs ?? []).slice(-limit),
        },
      });
    }

    case 'apex_list_packages': {
      const packages = service.listPackages(user.id, {
        appId: typeof safeArgs.app_id === 'string' && safeArgs.app_id ? safeArgs.app_id : undefined,
      });
      return ok({ ok: true, packages });
    }

    case 'apex_get_package': {
      const packageId = requireString(safeArgs, 'package_id');
      return ok({ ok: true, package: service.getPackageDetails(packageId, user.id) });
    }

    case 'apex_download_package': {
      const packageId = requireString(safeArgs, 'package_id');
      const result = service.downloadPackage(packageId, user.id);
      return ok({
        ok: true,
        filename: result.filename,
        bytes: result.buffer.length,
        digest: result.digest,
        signatureValid: Boolean(result.signature?.valid),
        keyId: result.signature?.keyId ?? null,
        base64: result.buffer.toString('base64'),
      });
    }

    case 'apex_download_source_bundle': {
      const packageId = requireString(safeArgs, 'package_id');
      const result = await service.downloadSourceBundle(packageId, user.id);
      let bundle = null;
      try {
        bundle = JSON.parse(result.buffer.toString('utf8'));
      } catch {
        bundle = null;
      }
      return ok({
        ok: true,
        filename: result.filename,
        bytes: result.buffer.length,
        sha256: result.digest,
        bundle,
        ...(bundle ? {} : { raw: result.buffer.toString('utf8') }),
      });
    }

    case 'apex_deploy_package': {
      const packageId = requireString(safeArgs, 'package_id');
      const deployment = await service.deployPackage(packageId, user.id, {
        access: typeof safeArgs.access === 'string' && safeArgs.access ? safeArgs.access : undefined,
      });
      return ok({ ok: true, deployment });
    }

    case 'apex_runtime_info': {
      const appId = requireString(safeArgs, 'app_id');
      const resolved = service.resolveRuntimePackage(appId, {
        token: typeof safeArgs.token === 'string' && safeArgs.token ? safeArgs.token : null,
        viewer: user,
        version: typeof safeArgs.version === 'string' && safeArgs.version ? safeArgs.version : null,
      });
      const base = ctx.config.server.publicUrl;
      const encoded = encodeURIComponent(resolved.header.appId);
      return ok({
        ok: true,
        appId: resolved.header.appId,
        appName: resolved.header.appName,
        version: resolved.header.appVersion,
        packageId: resolved.header.packageId,
        runtimeVersion: resolved.header.runtimeVersion,
        entry: resolved.header.entry,
        target: resolved.header.target,
        access: resolved.record.access,
        digest: resolved.record.digest,
        signature: { algorithm: 'ed25519', keyId: resolved.header.signature?.keyId ?? null, publicKey: resolved.header.signature?.publicKey ?? null },
        runtimeUrl: `${base}/runtime/${encoded}`,
        packageUrl: `${base}/runtime/${encoded}/package`,
        sourceBundleUrl: `${base}/runtime/${encoded}/source-bundle`,
      });
    }

    case 'apex_capabilities': {
      return ok({ ok: true, ...(await service.capabilities()) });
    }

    default:
      throw new ApiError(400, 'UNKNOWN_TOOL', `Unknown tool: ${name}`);
  }
}
