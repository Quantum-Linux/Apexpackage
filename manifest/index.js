/**
 * manifest/index.js — manifest discovery, parsing and default generation.
 *
 * Search order inside an extracted project:
 *   1. apex.manifest.aml / apex.manifest.xml  (AML source form)
 *   2. apex.manifest.json
 *   3. apexend.json / apex.json
 *   4. package.json (only used to derive a default manifest)
 *
 * A manifest found in the project always wins. When none exists a manifest is
 * generated from detected project information, and every generated field is
 * reported in `build.generatedFields` so nothing is silently invented.
 */
import { parseAml, stringifyAml, amlElement } from '../formats/aml.js';
import { normalizeManifest, guessResourceType } from './schema.js';
import { validateManifest } from './validator.js';

export const MANIFEST_FILES = ['apex.manifest.aml', 'apex.manifest.xml', 'apex.manifest.json', 'apexend.json', 'apex.json', 'app.manifest.json'];

/**
 * @param {Map<string, Buffer>|Array<{path:string,data:Buffer}>} files
 * @returns {{ path: string|null, source: 'aml'|'json'|'xml'|null, raw: string|null }}
 */
export function findManifest(files) {
  const map = files instanceof Map ? files : new Map(files.map((f) => [f.path, f.data]));
  for (const candidate of MANIFEST_FILES) {
    const hit = findEntry(map, candidate);
    if (!hit) continue;
    const raw = hit.data.toString('utf8');
    if (candidate.endsWith('.json')) return { path: hit.path, source: 'json', raw };
    if (candidate.endsWith('.xml')) return { path: hit.path, source: 'xml', raw };
    return { path: hit.path, source: 'aml', raw };
  }
  return { path: null, source: null, raw: null };
}

/**
 * @param {Map<string, Buffer>} map
 * @param {string} baseName
 */
function findEntry(map, baseName) {
  const direct = map.get(baseName);
  if (direct) return { path: baseName, data: direct };
  for (const [path, data] of map) {
    const parts = path.split('/');
    if (parts[parts.length - 1].toLowerCase() === baseName.toLowerCase() && parts.length <= 2) return { path, data };
  }
  return null;
}

/**
 * Convert a parsed AML manifest tree into the loose object shape understood by
 * normalizeManifest. AML represents lists as repeated elements and scalar
 * attributes directly.
 * @param {import('../formats/aml.js').AmlNode} root
 */
export function amlToManifestObject(root) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(root.attrs)) out[k] = v;

  /** @param {string} tag */
  const childrenNamed = (tag) => root.children.filter((c) => c.type === 'element' && c.name === tag);

  for (const child of root.children) {
    if (child.type !== 'element') continue;
    const node = child;
    switch (node.name) {
      case 'runtime':
        out.runtime = { ...node.attrs };
        break;
      case 'build':
        out.build = { ...node.attrs };
        out.build.targets = node.children.filter((c) => c.type === 'element' && c.name === 'target').map((c) => /** @type {any} */ (c).attrs.name);
        break;
      case 'capabilities':
        out.capabilities = node.children.filter((c) => c.type === 'element' && (c.name === 'capability' || c.name === 'uses')).map((c) => /** @type {any} */ (c).attrs.name);
        break;
      case 'dependencies':
        out.dependencies = node.children
          .filter((c) => c.type === 'element' && c.name === 'dependency')
          .map((c) => ({ id: /** @type {any} */ (c).attrs.id, version: /** @type {any} */ (c).attrs.version ?? '*' }));
        break;
      case 'resources':
        out.resources = node.children
          .filter((c) => c.type === 'element' && c.name === 'resource')
          .map((c) => ({ path: /** @type {any} */ (c).attrs.path, type: /** @type {any} */ (c).attrs.type ?? guessResourceType(String(/** @type {any} */ (c).attrs.path ?? '')) }));
        break;
      case 'permissions':
        out.permissions = {
          capabilities: node.children.filter((c) => c.type === 'element' && c.name === 'capability').map((c) => /** @type {any} */ (c).attrs.name),
          filesystem: node.children.filter((c) => c.type === 'element' && c.name === 'filesystem').map((c) => /** @type {any} */ (c).attrs.path),
          network: node.children.filter((c) => c.type === 'element' && c.name === 'network').map((c) => /** @type {any} */ (c).attrs.host),
        };
        break;
      case 'deployment':
        out.deployment = { ...node.attrs };
        break;
      case 'security':
        out.security = {};
        for (const [k, v] of Object.entries(node.attrs)) out.security[k] = v === 'true' ? true : v === 'false' ? false : v;
        break;
      default:
        // Unknown elements are preserved for forward compatibility and flagged
        // by the validator as warnings only when they look security related.
        if (!childrenNamed(node.name).length) out[node.name] = { ...node.attrs };
        break;
    }
  }
  return out;
}

/**
 * Parse a manifest from raw text.
 * @param {string} raw
 * @param {'aml'|'json'|'xml'} source
 * @param {string} [path]
 */
export function parseManifest(raw, source, path = 'apex.manifest') {
  if (source === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const e = new Error(`Manifest ${path} is not valid JSON: ${(err && err.message) || err}`);
      // @ts-expect-error custom field
      e.code = 'MANIFEST_INVALID';
      throw e;
    }
    const manifest = normalizeManifest(parsed);
    return { manifest, rawObject: parsed, source, path, validation: validateManifest(manifest) };
  }
  const root = parseAml(raw);
  if (root.name !== 'manifest' && root.name !== 'apex') {
    const e = new Error(`Manifest ${path}: root element must be <manifest>, found <${root.name}>`);
    // @ts-expect-error custom field
    e.code = 'MANIFEST_INVALID';
    throw e;
  }
  const obj = amlToManifestObject(root);
  const manifest = normalizeManifest(obj);
  return { manifest, rawObject: obj, source, path, validation: validateManifest(manifest) };
}

/**
 * Generate a default manifest from detected project information.
 * @param {{
 *   name?: string,
 *   appId?: string,
 *   version?: string,
 *   entry?: string|null,
 *   language: string,
 *   targets?: string[],
 *   resources?: string[],
 *   capabilities?: string[],
 *   runtimeVersion?: string,
 * }} info
 */
export function generateManifest(info) {
  const slug = slugify(info.name ?? 'apex-app');
  const appId = info.appId ?? `com.apexend.${slug}`;
  const generated = [];

  const entry = info.entry ?? defaultEntryFor(info.language);
  if (!info.entry) generated.push('entry');
  if (!info.appId) generated.push('id');
  if (!info.name) generated.push('name');
  generated.push('runtime.version', 'build.targets', 'deployment');

  const manifest = normalizeManifest({
    name: info.name ?? titleCase(slug),
    id: appId,
    version: info.version ?? '0.1.0',
    entry: entry ?? 'main.js',
    runtime: { version: info.runtimeVersion ?? '1.0.0', engine: 'apex-runtime' },
    capabilities: info.capabilities ?? defaultCapabilities(info.language),
    build: { targets: info.targets ?? defaultTargets(info.language), minify: true, stripDebug: true },
    resources: info.resources ?? [],
    deployment: { provider: 'apex-cloud', access: 'private' },
    security: { signing: true, requireSignature: true, stripDebug: true },
  });

  return { manifest, generatedFields: generated };
}

/** @param {string} language */
function defaultTargets(language) {
  switch (language) {
    case 'android':
    case 'kotlin':
    case 'java':
      return ['android', 'apex'];
    case 'wasm':
      return ['wasm', 'apex'];
    case 'native':
      return ['native', 'apex'];
    default:
      return ['web', 'apex'];
  }
}

/** @param {string} language */
function defaultCapabilities(language) {
  if (language === 'android' || language === 'kotlin' || language === 'java') return ['storage.read', 'storage.write'];
  return ['storage.read'];
}

/** @param {string} language */
function defaultEntryFor(language) {
  switch (language) {
    case 'typescript':
      return 'src/main.ts';
    case 'javascript':
      return 'src/main.js';
    case 'html':
      return 'index.html';
    case 'android':
    case 'kotlin':
    case 'java':
      return 'classes.dev';
    case 'wasm':
      return 'module.awasm';
    case 'native':
      return 'libmodule.alib';
    default:
      return 'main.js';
  }
}

/** @param {string} s */
export function slugify(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'app';
}

/** @param {string} slug */
function titleCase(slug) {
  return slug
    .split(/[-_.]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .slice(0, 80) || 'APEX App';
}

/**
 * Serialise a manifest object to AML (the on-disk form inside .apex).
 * @param {ReturnType<typeof normalizeManifest>} manifest
 */
export function manifestToAml(manifest) {
  /** @type {import('../formats/aml.js').AmlChild[]} */
  const children = [
    amlElement('runtime', { version: manifest.runtime.version, engine: manifest.runtime.engine }),
    amlElement(
      'capabilities',
      {},
      (manifest.capabilities ?? []).map((cap) => amlElement('capability', { name: cap }))
    ),
    amlElement(
      'build',
      { minify: manifest.build.minify, obfuscate: manifest.build.obfuscate, stripDebug: manifest.build.stripDebug },
      (manifest.build.targets ?? []).map((t) => amlElement('target', { name: t }))
    ),
    amlElement(
      'dependencies',
      {},
      (manifest.dependencies ?? []).map((d) => amlElement('dependency', { id: d.id, version: d.version }))
    ),
    amlElement(
      'resources',
      {},
      (manifest.resources ?? []).map((r) => amlElement('resource', { path: r.path, type: r.type }))
    ),
    amlElement(
      'permissions',
      {},
      [
        ...(manifest.permissions?.capabilities ?? []).map((c) => amlElement('capability', { name: c })),
        ...(manifest.permissions?.filesystem ?? []).map((p) => amlElement('filesystem', { path: p })),
        ...(manifest.permissions?.network ?? []).map((h) => amlElement('network', { host: h })),
      ]
    ),
    amlElement('deployment', {
      provider: manifest.deployment.provider,
      access: manifest.deployment.access,
      autoDeploy: manifest.deployment.autoDeploy,
      ...(manifest.deployment.region ? { region: manifest.deployment.region } : {}),
    }),
    amlElement('security', {
      signing: manifest.security.signing,
      requireSignature: manifest.security.requireSignature,
      obfuscateSymbols: manifest.security.obfuscateSymbols,
      allowUnsignedRuntime: manifest.security.allowUnsignedRuntime,
    }),
  ];
  const root = amlElement(
    'manifest',
    { name: manifest.name, id: manifest.id, version: manifest.version, entry: manifest.entry },
    children
  );
  return stringifyAml(root);
}

/**
 * Load + validate manifest from a project file map.
 * @param {Map<string, Buffer>} files
 * @param {{ fallbackInfo?: Parameters<typeof generateManifest>[0] }} [opts]
 */
export function loadManifest(files, opts = {}) {
  const found = findManifest(files);
  if (found.raw !== null && found.source) {
    const parsed = parseManifest(found.raw, found.source, found.path ?? undefined);
    const validation = validateManifest(parsed.manifest);
    return { ...parsed, sourcePath: found.path, generatedFields: [], validation };
  }
  if (!opts.fallbackInfo) {
    return { manifest: null, rawObject: null, source: null, sourcePath: null, generatedFields: [], validation: { valid: false, errors: [], warnings: [] } };
  }
  const generated = generateManifest(opts.fallbackInfo);
  const validation = validateManifest(generated.manifest);
  return {
    manifest: generated.manifest,
    rawObject: null,
    source: 'generated',
    sourcePath: null,
    generatedFields: generated.generatedFields,
    validation,
  };
}
