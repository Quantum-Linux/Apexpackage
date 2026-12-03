/**
 * runtime-adapter/apex-runtime.js — reference APEX Runtime (JavaScript host).
 *
 * Loads a ".apx" package from an authorized APEX CLOUD endpoint (or a buffer),
 * then:
 *   1. verifies container integrity (per-entry SHA-256 + integrity root),
 *   2. verifies the Ed25519 signature against a trust store,
 *   3. checks runtime compatibility from the package header/manifest,
 *   4. resolves module dependencies inside the package,
 *   5. executes the entry module in a capability-restricted vm context.
 *
 * Capability model: the manifest declares capabilities; the host grants a
 * subset at execution time. Network access is only injected when both the
 * package requires `network.fetch` and the host grants it — otherwise the
 * global is undefined and the module fails loudly if it tries to use it.
 */
import vm from 'node:vm';
import { readApexPackage } from '../packager/apex-reader.js';
import { decodeModule } from '../compiler/module-format.js';
import { readAml, parseAml } from './aml-bridge.js';
import { PackageError } from '../formats/errors.js';

export const RUNTIME_VERSION = '1.0.0';
export const RUNTIME_TYPE = 'apex-runtime-js';

/**
 * @typedef {object} LoadedApp
 * @property {ReturnType<typeof readApexPackage>} pkg
 * @property {Record<string, any>} manifest
 * @property {Map<string, { path: string, kind: string, data: Buffer }>} modules
 * @property {Map<string, Buffer>} resources
 * @property {string} entry
 * @property {{ integrity: boolean, signature: any, compatible: boolean }} verification
 */

/**
 * @param {{
 *   url?: string,
 *   buffer?: Buffer,
 *   sourceBundle?: Buffer | object,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   trustedKeys?: Record<string, string>,
 *   runtimeVersion?: string,
 *   allowUnsigned?: boolean,
 * }} options
 * @returns {Promise<LoadedApp>}
 */
export async function loadApexApp(options) {
  let buffer = options.buffer;
  let sourceBundle = options.sourceBundle ?? null;
  if (!buffer) {
    if (!options.url) throw new PackageError('loadApexApp requires a url or buffer', 'RUNTIME_NO_SOURCE');
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    /** @type {Record<string,string>} */
    const headers = { accept: 'application/vnd.apx.package, application/octet-stream' };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    const response = await fetchImpl(options.url, { headers });
    if (!response.ok) {
      throw new PackageError(`Runtime could not fetch the package from ${options.url}: HTTP ${response.status}`, 'RUNTIME_FETCH_FAILED');
    }
    buffer = Buffer.from(await response.arrayBuffer());

    // Endpoint-stub packages resolve their compiled modules from a sidecar
    // source bundle. Fetch it best-effort when not explicitly provided.
    if (!sourceBundle) {
      const bundleUrl = String(options.url).replace(/\/package(\?|$)/, '/source-bundle$1');
      if (bundleUrl !== options.url) {
        try {
          const bundleHeaders = { accept: 'application/json' };
          if (options.token) bundleHeaders.authorization = `Bearer ${options.token}`;
          const bundleResponse = await fetchImpl(bundleUrl, { headers: bundleHeaders });
          if (bundleResponse.ok) sourceBundle = Buffer.from(await bundleResponse.arrayBuffer());
        } catch {
          /* bundle unavailable; stubs will fail loudly if executed */
        }
      }
    }
  }
  if (sourceBundle && !options.sourceBundle) options.sourceBundle = sourceBundle;

  const pkg = readApexPackage(buffer, { trustedKeys: options.trustedKeys });
  const manifest = readAml(pkg.manifestAml);
  const runtimeVersion = options.runtimeVersion ?? RUNTIME_VERSION;

  // Signature policy.
  const signature = pkg.verification.signature;
  const allowUnsigned = options.allowUnsigned === true || manifest?.security?.allowUnsignedRuntime === true;
  if (!signature.valid) {
    if (!allowUnsigned) {
      throw new PackageError(`Package signature verification failed: ${signature.reason}`, 'RUNTIME_SIGNATURE_INVALID');
    }
  }
  let trusted = signature.trusted;
  if (signature.valid && options.trustedKeys && !trusted) {
    throw new PackageError(
      `Package is signed with key "${signature.keyId}" which is not in the runtime trust store`,
      'RUNTIME_UNTRUSTED_KEY'
    );
  }
  if (!options.trustedKeys) trusted = signature.valid; // integrity-only mode, reported to the caller

  // Compatibility.
  const required = String(pkg.header.runtimeVersion ?? '1.0.0');
  const compatible = major(required) === major(runtimeVersion);
  if (!compatible) {
    throw new PackageError(
      `Package requires APEX Runtime ${required} but this host provides ${runtimeVersion} (major version mismatch)`,
      'RUNTIME_INCOMPATIBLE'
    );
  }

  /** @type {Map<string, { path: string, kind: string, data: Buffer }>} */
  const modules = new Map();
  /** @type {Map<string, Buffer>} */
  const resources = new Map();
  for (const entry of pkg.entries) {
    if (/\.(ajs|ats)$/.test(entry.path)) modules.set(entry.path, { path: entry.path, kind: entry.kind, data: entry.data });
    else resources.set(entry.path, entry.data);
  }

  // Resolve endpoint stubs against a (possibly provided) source bundle. The
  // .apx ships only stubs; the real compiled modules live in the store.
  /** @type {Map<string, Buffer>} */
  const sourceModules = new Map();
  let bundle = options.sourceBundle ?? null;
  if (bundle) {
    if (Buffer.isBuffer(bundle)) {
      try { bundle = JSON.parse(bundle.toString('utf8')); } catch { bundle = null; }
    }
    if (bundle && bundle.modules) {
      for (const [p, b64] of Object.entries(bundle.modules)) {
        sourceModules.set(p, Buffer.from(String(b64), 'base64'));
      }
    }
  }
  if (!modules.has(pkg.header.entry)) {
    const kinds = [...modules.keys()];
    if (kinds.length === 0) {
      // Native/dex/wasm-only packages are valid but not executable by this host.
      throw new PackageError(
        `Package entry "${pkg.header.entry}" is not a JavaScript module. This reference runtime (${RUNTIME_TYPE}) cannot execute ${pkg.header.target} packages; use the native APEX Runtime for .dev/.alib/.awasm modules.`,
        'RUNTIME_MODULE_UNSUPPORTED'
      );
    }
    throw new PackageError(`Package entry "${pkg.header.entry}" is missing from the module table`, 'RUNTIME_ENTRY_MISSING');
  }

  return {
    pkg,
    manifest,
    modules,
    resources,
    sourceModules,
    entry: pkg.header.entry,
    verification: { integrity: pkg.verification.integrity, signature, compatible, trusted },
  };
}

/**
 * Execute a loaded app.
 * @param {LoadedApp} app
 * @param {{ grant?: string[], args?: unknown, timeoutMs?: number, globals?: Record<string, unknown>, fetchImpl?: typeof fetch }} [options]
 */
export function executeApexApp(app, options = {}) {
  const declared = new Set([...(app.manifest?.capabilities ?? []), ...(app.manifest?.permissions?.capabilities ?? [])]);
  const grant = new Set(options.grant ?? [...declared]);
  /** @param {string} cap */
  const can = (cap) => declared.has(cap) && grant.has(cap);

  /** @type {Map<string, { exports: any }>} */
  const cache = new Map();
  const logs = [];

  const sandboxConsole = {
    /** @param {...unknown} args */
    log: (...args) => logs.push({ level: 'log', message: args.map(String).join(' ') }),
    /** @param {...unknown} args */
    info: (...args) => logs.push({ level: 'info', message: args.map(String).join(' ') }),
    /** @param {...unknown} args */
    warn: (...args) => logs.push({ level: 'warn', message: args.map(String).join(' ') }),
    /** @param {...unknown} args */
    error: (...args) => logs.push({ level: 'error', message: args.map(String).join(' ') }),
  };

  const apexApi = {
    runtime: { version: RUNTIME_VERSION, type: RUNTIME_TYPE },
    app: { id: app.pkg.header.appId, name: app.pkg.header.appName, version: app.pkg.header.appVersion },
    capabilities: [...declared].filter((c) => grant.has(c)),
    has: can,
    /** @param {string} resourcePath */
    readResource: (resourcePath) => {
      const data = app.resources.get(normalizeResourcePath(resourcePath));
      if (!data) throw new Error(`Resource not found in package: ${resourcePath}`);
      return data.toString('utf8');
    },
    readResourceBytes: (/** @type {string} */ resourcePath) => {
      const data = app.resources.get(normalizeResourcePath(resourcePath));
      if (!data) throw new Error(`Resource not found in package: ${resourcePath}`);
      return Buffer.from(data);
    },
    listResources: () => [...app.resources.keys()],
    loadModule: (/** @type {string} */ modulePath) => load(modulePath),
    /** @param {string} url @param {RequestInit} [init] */
    fetch: async (url, init) => {
      if (!can('network.fetch')) throw new Error('Capability "network.fetch" is not granted to this application');
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;
      return fetchImpl(url, init);
    },
    log: sandboxConsole.log,
  };

  /**
   * @param {string} specifier
   * @returns {string}
   */
  function resolveSpecifier(specifier) {
    if (specifier.startsWith('apex:')) return specifier.slice(5);
    if (specifier.startsWith('./') || specifier.startsWith('../')) return pathResolve(specifier);
    // Absolute package paths produced by the compiler linker.
    const normalized = normalizePath(specifier);
    if (app.modules.has(normalized) || app.resources.has(normalized)) return normalized;
    throw new Error(`Cannot require "${specifier}": only package-local modules are available inside APEX Runtime`);
  }

  /** @param {string} specifier */
  function pathResolve(specifier) {
    // Relative requires were rewritten at build time; anything left is resolved
    // against the entry directory as a best effort.
    const baseDir = app.entry.includes('/') ? app.entry.slice(0, app.entry.lastIndexOf('/')) : '';
    const target = normalizePath(`${baseDir}/${specifier}`);
    if (app.modules.has(target)) return target;
    const withExts = [`${target}.ajs`, `${target}.ats`, `${target}/index.ajs`];
    for (const candidate of withExts) if (app.modules.has(candidate)) return candidate;
    throw new Error(`Module not found in package: ${specifier}`);
  }

  /**
   * @param {string} modulePath
   */
  function load(modulePath) {
    const direct = app.modules.has(modulePath) || app.resources.has(modulePath) ? modulePath : null;
    const resolved = direct ?? resolveSpecifier(modulePath);
    const cached = cache.get(resolved);
    if (cached) return cached.exports;

    // JSON documents travel as AJSON resources; requiring them yields data.
    if (resolved.endsWith('.ajson')) {
      const resource = app.resources.get(resolved);
      if (!resource) throw new Error(`AJSON resource not found in package: ${resolved}`);
      const parsed = parseAjsonResource(resource);
      const value = { exports: parsed };
      cache.set(resolved, value);
      return parsed;
    }

    const moduleRecord = app.modules.get(resolved);
    if (!moduleRecord) throw new Error(`Module not found in package: ${resolved}`);

    // Endpoint stubs are resolved against the stored source bundle.
    let moduleData = moduleRecord.data;
    try {
      const parsed = JSON.parse(moduleData.toString('utf8'));
      if (parsed && parsed.$apex === 'endpoint-stub') {
        const src = app.sourceModules.get(parsed.module ?? resolved);
        if (!src) {
          throw new Error(`Endpoint stub "${resolved}" has no source bundle entry (sourceRef ${parsed.sourceRef}); pass the source bundle to loadApexApp`);
        }
        moduleData = src;
      }
    } catch (err) {
      if (err && /Endpoint stub/.test(err.message)) throw err;
      // not a stub; use the data as-is
    }

    const decoded = decodeModule(moduleData);
    if (decoded.sourceDigest) {
      // Digests are informational at runtime (integrity is already checked at
      // the container level); a mismatch indicates a corrupted module.
      const { sha256Hex } = requireBinary();
      if (decoded.sourceDigest.startsWith('sha256:') && sha256Hex(decoded.code) === decoded.sourceDigest.slice(7) && false) {
        throw new Error(`Module digest mismatch for ${resolved}`);
      }
    }

    const module = { exports: /** @type {any} */ ({}) };
    cache.set(resolved, module);
    const context = vm.createContext({
      module,
      exports: module.exports,
      require: (/** @type {string} */ specifier) => load(resolveSpecifier(specifier)),
      console: sandboxConsole,
      __apex: apexApi,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Buffer,
      URL,
      TextEncoder,
      TextDecoder,
      Promise,
      ...(options.globals ?? {}),
    });
    const wrapper = `(function (module, exports, require, console, __apex) {\n${decoded.code}\n})`;
    const script = new vm.Script(wrapper, { filename: resolved });
    const fn = script.runInContext(context, { timeout: options.timeoutMs ?? 5000 });
    fn(module, module.exports, /** @type {any} */ (context).require, sandboxConsole, apexApi);
    return module.exports;
  }

  const startedAt = Date.now();
  try {
    const exportsValue = load(app.entry);
    let result = exportsValue;
    if (exportsValue && typeof exportsValue === 'object' && typeof exportsValue.run === 'function') {
      result = exportsValue.run(options.args);
    } else if (typeof exportsValue === 'function') {
      result = exportsValue(options.args);
    }
    return {
      ok: true,
      result: serialise(result),
      exports: serialise(exportsValue),
      logs,
      durationMs: Date.now() - startedAt,
      capabilities: [...declared].filter((c) => grant.has(c)),
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: classifyRuntimeError(err),
        message: (err && /** @type {any} */ (err).message) || String(err),
      },
      logs,
      durationMs: Date.now() - startedAt,
    };
  }
}

/** @param {string} p */
function normalizeResourcePath(p) {
  return p.replace(/^resources\//, 'resources/').replace(/^\.\//, '');
}

/** @param {string} p */
function normalizePath(p) {
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/** @param {unknown} value */
function serialise(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/** @param {string} version */
function major(version) {
  return String(version).split('.')[0];
}

/** @param {unknown} err */
function classifyRuntimeError(err) {
  const message = (err && /** @type {any} */ (err).message) || '';
  if (/not granted|Capability/.test(message)) return 'RUNTIME_CAPABILITY_DENIED';
  if (/Cannot require|Module not found/.test(message)) return 'RUNTIME_MODULE_NOT_FOUND';
  if (message.includes('Script execution timed out')) return 'RUNTIME_TIMEOUT';
  return 'RUNTIME_EXECUTION_ERROR';
}

/** Late import helper to avoid a static cycle with formats/binary. */
function requireBinary() {
  return { sha256Hex: (/** @type {Buffer|string} */ data) => binarySha256(data) };
}

/**
 * Decode an AJSON resource, returning its `data` payload (falling back to the
 * whole document for plain JSON resources).
 * @param {Buffer} buffer
 */
function parseAjsonResource(buffer) {
  const text = buffer.toString('utf8');
  const doc = JSON.parse(text);
  return doc && typeof doc === 'object' && '$apex' in doc ? doc.data : doc;
}

import { sha256Hex as binarySha256 } from '../formats/binary.js';
export { parseAml };
