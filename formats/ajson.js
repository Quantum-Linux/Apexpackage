/**
 * formats/ajson.js — AJSON (APEX JSON).
 *
 * AJSON is canonical JSON with a defined envelope. It exists so that build
 * output is byte-for-byte reproducible and so runtime metadata can carry
 * integrity information next to the data:
 *
 *   {"$apex":1,"kind":"resource|config|meta","digest":"sha256:...","data":<payload>}
 *
 * Canonicalisation: keys sorted (code-unit order), no insignificant
 * whitespace, numbers serialised with JSON.stringify semantics, `undefined`
 * values dropped. This is a real transformation (parse → normalise → emit),
 * not a rename of the .json file.
 */
import { sha256Hex } from './binary.js';
import { AjsonError } from './errors.js';

export const AJSON_VERSION = 1;

/**
 * @param {unknown} value
 * @returns {string} canonical JSON text
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(/** @type {number} */ (value))) throw new AjsonError('Cannot serialise non-finite number to AJSON');
    return JSON.stringify(value);
  }
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (t === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  throw new AjsonError(`Cannot serialise value of type ${t} to AJSON`);
}

/**
 * Build an AJSON envelope document.
 * @param {unknown} data
 * @param {{ kind?: 'resource'|'config'|'meta', extra?: Record<string, unknown> }} [opts]
 */
export function encodeAjson(data, opts = {}) {
  const body = canonicalJson(data);
  /** @type {Record<string, unknown>} */
  const doc = { $apex: AJSON_VERSION, kind: opts.kind ?? 'resource', data };
  if (opts.extra) Object.assign(doc, opts.extra);
  doc.digest = `sha256:${sha256Hex(body)}`;
  return canonicalJson(doc) + '\n';
}

/**
 * Parse an AJSON document, verifying the digest when present.
 * @param {string|Buffer} source
 * @param {{ verifyDigest?: boolean }} [opts]
 * @returns {{ version: number, kind: string, data: unknown, digest?: string, doc: Record<string, unknown> }}
 */
export function decodeAjson(source, opts = {}) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new AjsonError(`Invalid AJSON document: ${(err && err.message) || err}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AjsonError('AJSON document must be a JSON object');
  const doc = /** @type {Record<string, unknown>} */ (parsed);
  const version = doc.$apex;
  if (version !== AJSON_VERSION) throw new AjsonError(`Unsupported AJSON version ${String(version)} (expected ${AJSON_VERSION})`);
  if (typeof doc.digest === 'string' && opts.verifyDigest !== false) {
    const expected = `sha256:${sha256Hex(canonicalJson(doc.data))}`;
    if (expected !== doc.digest) throw new AjsonError('AJSON digest mismatch — document was modified after creation');
  }
  return {
    version: AJSON_VERSION,
    kind: typeof doc.kind === 'string' ? doc.kind : 'resource',
    data: doc.data,
    digest: typeof doc.digest === 'string' ? doc.digest : undefined,
    doc,
  };
}

/**
 * Transform a JSON document into APEX production form.
 * Generic JSON is canonicalised; known project descriptors have their
 * development-only sections stripped (this is what keeps build scripts and
 * dependency manifests out of the shipped package).
 *
 * @param {string|Buffer} source
 * @param {{ fileName?: string }} [opts]
 * @returns {{ text: string, removedKeys: string[], data: unknown }}
 */
export function transformJson(source, opts = {}) {
  let value;
  try {
    value = JSON.parse(Buffer.isBuffer(source) ? source.toString('utf8') : String(source));
  } catch (err) {
    throw new AjsonError(`Invalid JSON in ${opts.fileName ?? 'document'}: ${(err && err.message) || err}`);
  }
  const fileName = (opts.fileName ?? '').toLowerCase().split('/').pop();
  /** @type {string[]} */
  const removed = [];

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = /** @type {Record<string, unknown>} */ (value);
    if (fileName === 'package.json') {
      for (const key of ['devDependencies', 'scripts', 'publishConfig', 'husky', 'lint-staged', 'jest', 'ava', 'nyc', 'eslintConfig', 'prettier']) {
        if (key in obj) {
          delete obj[key];
          removed.push(key);
        }
      }
      // Keep the runtime contract only.
      const allowed = ['name', 'version', 'type', 'main', 'module', 'exports', 'browser', 'dependencies'];
      for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) {
          delete obj[key];
          removed.push(key);
        }
      }
    }
    for (const key of ['sourceMap', 'devtool', 'devServer']) {
      if (key in obj) {
        delete obj[key];
        removed.push(key);
      }
    }
  }

  return {
    text: encodeAjson(value, { kind: fileName === 'package.json' ? 'meta' : 'config' }),
    removedKeys: [...new Set(removed)].sort(),
    data: value,
  };
}
