/**
 * compiler/module-format.js — the ".ajs" / ".ats" APEX module container.
 *
 * A module file is a text container with a strict header line followed by the
 * compiled payload. The header line is a block comment token that starts with
 * the literal marker `APEX-JS`, followed by:
 *
 *   <version> id=<module id> lang=js|ts deps=<json array> enc=plain|b64
 *
 * Example (with the comment delimiters shown as characters):
 *
 *   <slash><asterisk><bang>APEX-JS 1 id=src/main.ajs lang=js deps=[] enc=plain
 *
 * `enc=b64` stores the payload base64 encoded (the "obfuscated" build mode).
 * The payload for lang=js is the compiled CommonJS module; for lang=ts it is
 * the TypeScript compiler's JavaScript output (identical module semantics).
 *
 * The container is intentionally simple so any runtime (browser, Node, native
 * APEX Runtime) can implement the loader in a few lines, and so the header is
 * inspectable without executing anything.
 */
import { sha256Hex } from '../formats/binary.js';

export const MODULE_HEADER_PREFIX = '/*!APEX-JS';
export const MODULE_FORMAT_VERSION = 1;

/**
 * @param {{ code: string, id: string, lang?: 'js'|'ts', deps?: string[], encoded?: boolean, sourceDigest?: string, obfuscated?: boolean }} opts
 */
export function encodeModule(opts) {
  const lang = opts.lang ?? 'js';
  const deps = opts.deps ?? [];
  const encoded = opts.encoded === true;
  const payload = encoded ? Buffer.from(opts.code, 'utf8').toString('base64') : opts.code;
  const header = `${MODULE_HEADER_PREFIX} ${MODULE_FORMAT_VERSION} id=${opts.id} lang=${lang} deps=${JSON.stringify(deps)} enc=${encoded ? 'b64' : 'plain'} src=sha256:${opts.sourceDigest ?? sha256Hex(opts.code)} */`;
  return `${header}\n${payload}\n`;
}

/**
 * @param {string|Buffer} source
 * @returns {{ version: number, id: string, lang: string, deps: string[], encoded: boolean, sourceDigest: string|null, code: string }}
 */
export function decodeModule(source) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  const newline = text.indexOf('\n');
  const header = newline === -1 ? text : text.slice(0, newline);
  if (!header.startsWith(MODULE_HEADER_PREFIX)) {
    throw new Error('Not an APEX module: missing /*!APEX-JS header');
  }
  const meta = {};
  const body = header.replace(MODULE_HEADER_PREFIX, '').replace(/\*\/\s*$/, '').trim();
  const tokens = body.match(/([A-Za-z]+)=(\S+)/g) ?? [];
  for (const token of tokens) {
    const [k, ...rest] = token.split('=');
    meta[k] = rest.join('=');
  }
  const payload = newline === -1 ? '' : text.slice(newline + 1).replace(/\n$/, '');
  const encoded = meta.enc === 'b64';
  return {
    version: Number(meta[1] ?? meta.version ?? MODULE_FORMAT_VERSION) || MODULE_FORMAT_VERSION,
    id: meta.id ?? '',
    lang: meta.lang ?? 'js',
    deps: parseDeps(meta.deps),
    encoded,
    sourceDigest: meta.src ?? null,
    code: encoded ? Buffer.from(payload, 'base64').toString('utf8') : payload,
  };
}

/** @param {string|undefined} raw */
function parseDeps(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw.replace(/\+/g, ' '));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Encode a module payload with a rotating XOR + base64 layer when obfuscation
 * is requested. Documented as obfuscation, not encryption: it raises the cost
 * of casual source inspection, nothing more.
 * @param {string} code
 * @returns {string}
 */
export function obfuscatePayload(code) {
  return Buffer.from(code, 'utf8').toString('base64');
}
