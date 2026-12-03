/**
 * manifest/schema.js — the APEX Manifest contract.
 *
 * The manifest is authored either as `apex.manifest.json` (canonical authoring
 * form) or `apex.manifest.aml` (AML form). Both are normalised into the same
 * object and validated against this schema before a build is allowed to
 * continue. Security settings are never silently ignored: an unknown
 * capability or a malformed permission is a hard build error.
 */

/** Capabilities an application may request at runtime. */
export const CAPABILITIES = Object.freeze([
  'storage.read',
  'storage.write',
  'network.fetch',
  'network.socket',
  'device.camera',
  'device.microphone',
  'device.location',
  'device.notifications',
  'device.filesystem',
  'accounts.profile',
  'database.query',
  'runtime.threads',
  'runtime.native',
]);

/** Compilation targets the packager can emit. */
export const TARGETS = Object.freeze(['web', 'android', 'wasm', 'native', 'apex']);

/** Access levels for a deployment. */
export const ACCESS_LEVELS = Object.freeze(['private', 'authenticated', 'public']);

export const SCHEMA = Object.freeze({
  name: { type: 'string', required: true, maxLength: 80 },
  id: {
    type: 'string',
    required: true,
    pattern: /^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*)+$/,
    description: 'reverse-DNS application identifier, e.g. com.example.app',
  },
  version: { type: 'string', required: true, pattern: /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, description: 'semver' },
  entry: { type: 'string', required: true, maxLength: 255 },
  runtime: { type: 'object', required: false },
  capabilities: { type: 'array', required: false },
  dependencies: { type: 'array', required: false },
  build: { type: 'object', required: false },
  resources: { type: 'array', required: false },
  permissions: { type: 'object', required: false },
  deployment: { type: 'object', required: false },
  security: { type: 'object', required: false },
});

const DEFAULT_RUNTIME = Object.freeze({ version: '1.0.0', engine: 'apex-runtime' });

/**
 * Normalise loose author input (JSON or AML derived) into the canonical
 * manifest shape used by the build engine.
 * @param {Record<string, any>} input
 */
export function normalizeManifest(input) {
  const src = input && typeof input === 'object' ? input : {};
  /** @type {Record<string, any>} */
  const m = {
    name: src.name ?? src.appName ?? null,
    id: src.id ?? src.appId ?? src.applicationId ?? null,
    version: src.version ?? '1.0.0',
    entry: src.entry ?? src.entryPoint ?? src.main ?? null,
    runtime: {
      version: String(src.runtime?.version ?? src.runtimeVersion ?? DEFAULT_RUNTIME.version),
      engine: String(src.runtime?.engine ?? DEFAULT_RUNTIME.engine),
    },
    capabilities: toArray(src.capabilities ?? src.permissions?.capabilities).map(String),
    dependencies: toArray(src.dependencies).map((dep) =>
      typeof dep === 'string' ? { id: dep, version: '*' } : { id: String(dep?.id ?? dep?.name ?? ''), version: String(dep?.version ?? '*') }
    ),
    build: {
      targets: toArray(src.build?.targets ?? src.compilationTargets ?? src.targets).map(String),
      minify: src.build?.minify !== false,
      obfuscate: src.build?.obfuscate === true,
      stripDebug: src.build?.stripDebug !== false,
      sourceMaps: src.build?.sourceMaps === true,
      include: toArray(src.build?.include).map(String),
      exclude: toArray(src.build?.exclude).map(String),
    },
    resources: toArray(src.resources).map((r) =>
      typeof r === 'string' ? { path: r, type: guessResourceType(r) } : { path: String(r?.path ?? ''), type: String(r?.type ?? guessResourceType(String(r?.path ?? ''))) }
    ),
    permissions: {
      capabilities: toArray(src.permissions?.capabilities ?? src.capabilities).map(String),
      filesystem: toArray(src.permissions?.filesystem).map(String),
      network: toArray(src.permissions?.network).map(String),
      database: toArray(src.permissions?.database).map(String),
    },
    deployment: {
      provider: String(src.deployment?.provider ?? 'apex-cloud'),
      access: String(src.deployment?.access ?? 'private'),
      region: src.deployment?.region ? String(src.deployment.region) : null,
      autoDeploy: src.deployment?.autoDeploy === true,
    },
    security: {
      signing: src.security?.signing !== false,
      requireSignature: src.security?.requireSignature !== false,
      obfuscateSymbols: src.security?.obfuscateSymbols === true,
      allowUnsignedRuntime: src.security?.allowUnsignedRuntime === true,
      exposeSources: src.security?.exposeSources === true,
    },
  };
  return m;
}

/** @param {unknown} v @returns {any[]} */
function toArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** @param {string} path */
export function guessResourceType(path) {
  const ext = (path.split('.').pop() ?? '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) return 'audio';
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  if (['ttf', 'otf', 'woff', 'woff2'].includes(ext)) return 'font';
  if (['json', 'ajson', 'yaml', 'yml', 'toml'].includes(ext)) return 'data';
  if (['aml', 'xml', 'html', 'htm'].includes(ext)) return 'markup';
  return 'asset';
}
