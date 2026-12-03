/**
 * sdk/APEX.js — the APEX.js client runtime.
 *
 * APEX.js is the browser/Node loader for signed ".apx" application packages
 * produced by APEX PACKAGE. It is dependency-free and uses only Web standards
 * (`crypto.subtle`, `fetch`, `TextDecoder`), so the same file runs in a page,
 * a worker, and Node 20+.
 *
 * What it does, in order, and refuses to do anything else until each step passes:
 *   1. parse the binary container (magic, format version, header, TOC, manifest,
 *      payload, integrity block, Ed25519 signature, trailer),
 *   2. verify per-entry SHA-256, the entry root and the payload digest,
 *   3. verify the Ed25519 signature over header+TOC+manifest+payload+trailer,
 *   4. check that the signing key is trusted (when a trust store is given),
 *   5. check runtime major-version compatibility,
 *   6. only then instantiate package modules, resolving imports inside the
 *      package and exposing the `__apex` capability API.
 *
 * The verifier is not optional: an unsigned or tampered package throws before
 * any module source is evaluated.
 *
 * Usage:
 *   import APEX from './sdk/APEX.js';
 *   const app = await APEX.load('https://…/runtime/com.example.app', {
 *     token, trustedKeys: { 'apex-…': '-----BEGIN PUBLIC KEY-----…' },
 *   });
 *   const out = await app.run({ args: { name: 'APEXEND' } });
 *   out.result, out.logs, app.manifest, app.verification
 *
 * Note on sandboxing: a browser cannot isolate code it runs. APEX.js gates the
 * `__apex` capability API (network fetch, resource access), but it is not an OS
 * security boundary. Run untrusted packages in a worker/iframe or in the native
 * APEX Runtime.
 */

export const VERSION = '1.0.0';
export const RUNTIME_TYPE = 'apex.js';
export const APEX_MAGIC = 'APEXPKG\0';
export const APEX_FOOTER_MAGIC = 'APEXEND\0';
export const APEX_FORMAT_VERSION = 1;
export const MODULE_HEADER_PREFIX = '/*!APEX-JS';

/** @typedef {'PACKAGE_TRUNCATED'|'PACKAGE_BAD_MAGIC'|'PACKAGE_BAD_TRAILER'|'PACKAGE_UNSUPPORTED_VERSION'|'PACKAGE_BAD_HEADER'|'PACKAGE_BAD_TOC'|'PACKAGE_BAD_LAYOUT'|'PACKAGE_UNSAFE_PATH'|'PACKAGE_INTEGRITY'|'PACKAGE_SIGNATURE_INVALID'|'PACKAGE_UNTRUSTED_KEY'|'PACKAGE_UNSIGNED'|'RUNTIME_INCOMPATIBLE'|'RUNTIME_ENTRY_MISSING'|'RUNTIME_MODULE_UNSUPPORTED'|'RUNTIME_CAPABILITY_DENIED'|'RUNTIME_MODULE_NOT_FOUND'|'RUNTIME_EXECUTION_ERROR'|'RUNTIME_FETCH_FAILED'|'APEX_INVALID_INPUT'} ApexErrorCode */

export class ApexError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ApexError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

const textDecoder = new TextDecoder('utf-8');

/** @param {ArrayBuffer|Uint8Array} input @returns {Uint8Array} */
export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(/** @type {any} */ (input).buffer, /** @type {any} */ (input).byteOffset, /** @type {any} */ (input).byteLength);
  throw new ApexError('APEX_INVALID_INPUT', 'Expected an ArrayBuffer, Uint8Array or Buffer');
}

/** @param {Uint8Array} bytes @param {number} offset */
function u16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/** @param {Uint8Array} bytes @param {number} offset */
function u32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function u64(bytes, offset) {
  // Package sizes are far below 2^53; combine two u32 halves safely.
  return u32(bytes, offset) + u32(bytes, offset + 4) * 0x100000000;
}

/** @param {number} value @returns {Uint8Array} */
function u64le(value) {
  const out = new Uint8Array(8);
  const low = value >>> 0;
  const high = Math.floor(value / 0x100000000) >>> 0;
  for (let i = 0; i < 4; i++) {
    out[i] = (low >>> (i * 8)) & 0xff;
    out[4 + i] = (high >>> (i * 8)) & 0xff;
  }
  return out;
}

/** @param {Uint8Array} bytes @returns {string} */
function toHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/** @param {string} text @returns {string} */
function textToHex(text) {
  return toHex(new TextEncoder().encode(text));
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  /** @type {Record<string, number>} */
  const table = {};
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET[i]] = i;
  table['-'] = 62;
  table['_'] = 63;
  return table;
})();

/** @param {string} input @returns {Uint8Array} */
export function base64Decode(input) {
  const clean = String(input).replace(/[\s=]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (let i = 0; i < clean.length; i++) {
    const value = B64_LOOKUP[clean[i]];
    if (value === undefined) throw new ApexError('APEX_INVALID_INPUT', `Invalid base64 character "${clean[i]}"`);
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = (buffer >>> bits) & 0xff;
    }
  }
  return out.subarray(0, written);
}

/** @param {Uint8Array} bytes @returns {string} */
export function base64Encode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[a >> 2];
    out += B64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[c & 63] : '=';
  }
  return out;
}

/** @param {Uint8Array} bytes */
async function sha256Hex(bytes) {
  const digest = await subtle().digest('SHA-256', bytes);
  return toHex(new Uint8Array(digest));
}

/** @returns {SubtleCrypto} */
function subtle() {
  const cryptoImpl = /** @type {any} */ (globalThis).crypto;
  if (!cryptoImpl?.subtle) {
    throw new ApexError('APEX_INVALID_INPUT', 'WebCrypto is unavailable: APEX.js needs crypto.subtle (https, or Node 20+)');
  }
  return cryptoImpl.subtle;
}

/** @param {Uint8Array} bytes @returns {string} */
function utf8(bytes) {
  return textDecoder.decode(bytes);
}

/** @param {Uint8Array} a @param {Uint8Array} b */
function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// ---------------------------------------------------------------------------
// Ed25519 verification (WebCrypto, with a Node fallback for older runtimes)
// ---------------------------------------------------------------------------

/**
 * @param {string} pem SPKI public key
 * @returns {Uint8Array}
 */
function pemToDer(pem) {
  const body = String(pem)
    .replace(/-----BEGIN PUBLIC KEY-----/, '')
    .replace(/-----END PUBLIC KEY-----/, '')
    .replace(/\s+/g, '');
  if (!body) throw new ApexError('PACKAGE_UNTRUSTED_KEY', 'Public key is empty or not PEM encoded');
  return base64Decode(body);
}

/**
 * Verify an Ed25519 signature.
 * @param {{ publicKeyPem: string, signature: Uint8Array, data: Uint8Array }} input
 * @returns {Promise<boolean>}
 */
async function ed25519Verify(input) {
  const der = pemToDer(input.publicKeyPem);
  try {
    const key = await subtle().importKey('spki', der, { name: 'Ed25519' }, false, ['verify']);
    return await subtle().verify({ name: 'Ed25519' }, key, input.signature, input.data);
  } catch (err) {
    // Some Node builds and older browsers lack Ed25519 in WebCrypto. Fall back
    // to node:crypto when the host is Node, otherwise report the failure.
    const nodeCrypto = await tryNodeCrypto();
    if (!nodeCrypto) {
      throw new ApexError('PACKAGE_SIGNATURE_INVALID', `This host cannot verify Ed25519 signatures (${(err && /** @type {any} */ (err).message) || err})`);
    }
    const key = nodeCrypto.createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
    return nodeCrypto.verify(null, input.data, key, input.signature);
  }
}

/** @returns {Promise<any|null>} */
async function tryNodeCrypto() {
  const proc = /** @type {any} */ (globalThis).process;
  if (!proc?.versions?.node) return null;
  try {
    return await import(/* webpackIgnore: true */ 'node:crypto');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// AML (manifest) parsing — same grammar as formats/aml.js, kept dependency-free
// ---------------------------------------------------------------------------

/**
 * @typedef {object} AmlNode
 * @property {'element'} type
 * @property {string} name
 * @property {Record<string, string|number|boolean>} attrs
 * @property {AmlNode[]} children
 */

/**
 * Parse an AML manifest into its root element.
 * @param {string} source
 * @returns {AmlNode}
 */
export function parseAml(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  let sawDirective = false;
  /** @type {AmlNode[]} */ const stack = [];
  /** @type {AmlNode|null} */ let root = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith(';')) continue;
    if (!sawDirective) {
      const m = /^@aml\s+version=(\d+)$/.exec(line);
      if (!m) throw new ApexError('PACKAGE_BAD_HEADER', `Invalid AML directive on line ${i + 1}`);
      if (Number(m[1]) !== 1) throw new ApexError('PACKAGE_BAD_HEADER', `Unsupported AML version ${m[1]}`);
      sawDirective = true;
      continue;
    }
    if (line.startsWith('</')) {
      const m = /^<\/\s*([A-Za-z_][\w.:-]*)\s*>$/.exec(line);
      if (!m) throw new ApexError('PACKAGE_BAD_HEADER', `Malformed closing tag on line ${i + 1}`);
      const open = stack.pop();
      if (!open || open.name !== m[1]) throw new ApexError('PACKAGE_BAD_HEADER', `Mismatched closing tag </${m[1]}> on line ${i + 1}`);
      continue;
    }
    if (line.startsWith('#')) continue; // text nodes are irrelevant to the manifest contract
    if (line.startsWith('<')) {
      const selfClosing = /\/>$/.test(line);
      const inner = line.slice(1, selfClosing ? -2 : -1).trim();
      const node = parseAmlTag(inner, i + 1);
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(node);
      else if (root) throw new ApexError('PACKAGE_BAD_HEADER', `Multiple AML roots (<${node.name}>)`);
      else root = node;
      if (!selfClosing) stack.push(node);
      continue;
    }
    throw new ApexError('PACKAGE_BAD_HEADER', `Unrecognised AML line ${i + 1}`);
  }
  if (!root) throw new ApexError('PACKAGE_BAD_HEADER', 'AML manifest has no root element');
  if (stack.length) throw new ApexError('PACKAGE_BAD_HEADER', `Unclosed AML element <${stack[stack.length - 1].name}>`);
  return root;
}

/** @param {string} inner @param {number} line @returns {AmlNode} */
function parseAmlTag(inner, line) {
  const nameMatch = /^([A-Za-z_][\w.:-]*)/.exec(inner);
  if (!nameMatch) throw new ApexError('PACKAGE_BAD_HEADER', `Malformed AML tag on line ${line}`);
  const name = nameMatch[1];
  let rest = inner.slice(name.length).trim();
  /** @type {Record<string, string|number|boolean>} */ const attrs = {};
  while (rest.length) {
    const m = /^([A-Za-z_][\w.:-]*)\s*=\s*/.exec(rest);
    if (!m) throw new ApexError('PACKAGE_BAD_HEADER', `Malformed AML attribute list on line ${line}`);
    const key = m[1];
    rest = rest.slice(m[0].length);
    /** @type {string|number|boolean} */
    let value;
    if (rest[0] === '"' || rest[0] === "'") {
      const quote = rest[0];
      let out = '';
      let i = 1;
      for (; i < rest.length && rest[i] !== quote; i++) {
        if (rest[i] === '\\' && i + 1 < rest.length) out += unescapeAml(rest[++i]);
        else out += rest[i];
      }
      if (i >= rest.length) throw new ApexError('PACKAGE_BAD_HEADER', `Unterminated AML string on line ${line}`);
      value = out;
      rest = rest.slice(i + 1).trim();
    } else {
      const tokenMatch = /^([^\s]+)/.exec(rest);
      if (!tokenMatch) throw new ApexError('PACKAGE_BAD_HEADER', `Missing AML value on line ${line}`);
      const token = tokenMatch[1];
      rest = rest.slice(token.length).trim();
      value = token === 'true' ? true : token === 'false' ? false : /^-?\d+(\.\d+)?$/.test(token) ? Number(token) : token;
    }
    attrs[key] = value;
  }
  return { type: 'element', name, attrs, children: [] };
}

/** @param {string} ch @returns {string} */
function unescapeAml(ch) {
  return ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch;
}

/**
 * Convert the AML manifest tree into the canonical manifest object.
 * @param {AmlNode} root
 * @returns {Record<string, any>}
 */
export function amlToManifest(root) {
  /** @param {string} tag */
  const children = (tag) => root.children.filter((c) => c.name === tag);
  /** @param {AmlNode} node */
  const names = (node, tag) => node.children.filter((c) => c.name === tag).map((c) => String(c.attrs.name ?? ''));
  const out = { ...root.attrs };
  out.runtime = children('runtime').length ? { ...children('runtime')[0].attrs } : undefined;
  out.build = children('build').length ? { ...children('build')[0].attrs } : {};
  const buildNode = children('build')[0];
  if (buildNode) out.build.targets = names(buildNode, 'target');
  const capsNode = children('capabilities')[0];
  out.capabilities = capsNode ? [...names(capsNode, 'capability'), ...names(capsNode, 'uses')] : [];
  const depNode = children('dependencies')[0];
  out.dependencies = depNode ? depNode.children.filter((c) => c.name === 'dependency').map((c) => ({ id: String(c.attrs.id ?? ''), version: String(c.attrs.version ?? '*') })) : [];
  const resNode = children('resources')[0];
  out.resources = resNode ? resNode.children.filter((c) => c.name === 'resource').map((c) => ({ path: String(c.attrs.path ?? ''), type: String(c.attrs.type ?? 'asset') })) : [];
  const permNode = children('permissions')[0];
  out.permissions = permNode
    ? {
        capabilities: names(permNode, 'capability'),
        filesystem: permNode.children.filter((c) => c.name === 'filesystem').map((c) => String(c.attrs.path ?? '')),
        network: permNode.children.filter((c) => c.name === 'network').map((c) => String(c.attrs.host ?? '')),
      }
    : {};
  out.deployment = children('deployment').length ? { ...children('deployment')[0].attrs } : {};
  const secNode = children('security')[0];
  out.security = secNode ? { ...secNode.attrs } : {};
  return out;
}

// ---------------------------------------------------------------------------
// Module container (.ajs / .ats)
// ---------------------------------------------------------------------------

/**
 * @param {Uint8Array} bytes
 * @returns {{ id: string, lang: string, deps: string[], encoded: boolean, sourceDigest: string|null, code: string }}
 */
export function decodeModule(bytes) {
  const text = utf8(bytes);
  const newline = text.indexOf('\n');
  const header = newline === -1 ? text : text.slice(0, newline);
  if (!header.startsWith(MODULE_HEADER_PREFIX)) {
    throw new ApexError('PACKAGE_BAD_TOC', 'Module is missing its /*!APEX-JS header');
  }
  /** @type {Record<string,string>} */
  const meta = {};
  const body = header.replace(MODULE_HEADER_PREFIX, '').replace(/\*\/\s*$/, '').trim();
  for (const token of body.match(/([A-Za-z]+)=(\S+)/g) ?? []) {
    const idx = token.indexOf('=');
    meta[token.slice(0, idx)] = token.slice(idx + 1);
  }
  const payload = newline === -1 ? '' : text.slice(newline + 1).replace(/\n$/, '');
  const encoded = meta.enc === 'b64';
  let code = payload;
  if (encoded) {
    try {
      code = utf8(base64Decode(payload));
    } catch {
      throw new ApexError('PACKAGE_BAD_TOC', 'Module payload is marked enc=b64 but is not valid base64');
    }
  }
  let deps = [];
  try {
    const parsed = JSON.parse((meta.deps ?? '[]').replace(/\+/g, ' '));
    deps = Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    deps = [];
  }
  return { id: meta.id ?? '', lang: meta.lang ?? 'js', deps, encoded, sourceDigest: meta.src ?? null, code };
}

// ---------------------------------------------------------------------------
// Package parsing and verification
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ApexEntry
 * @property {string} path
 * @property {string} kind
 * @property {number} offset
 * @property {number} size
 * @property {string} sha256
 * @property {Uint8Array} data
 * @property {Record<string, unknown>} [meta]
 */

/**
 * Parse the container. Structural only: nothing is verified here except
 * bounds and framing (see {@link verifyPackage} for digests/signature).
 * @param {ArrayBuffer|Uint8Array} input
 */
export function parsePackage(input) {
  const buffer = toBytes(input);
  const minLength = 8 + 2 + 2 + 4 + 4 + 4 + 4 + 12 + 8;
  if (buffer.length < minLength) throw new ApexError('PACKAGE_TRUNCATED', 'Package is truncated');

  if (utf8(buffer.subarray(0, 8)) !== APEX_MAGIC) {
    throw new ApexError('PACKAGE_BAD_MAGIC', 'Not an APEX package (invalid magic)');
  }
  if (utf8(buffer.subarray(buffer.length - 8)) !== APEX_FOOTER_MAGIC) {
    throw new ApexError('PACKAGE_BAD_TRAILER', 'Package trailer is missing (truncated or not a .apx file)');
  }

  let pos = 8;
  const formatVersion = u16(buffer, pos);
  pos += 2;
  if (formatVersion !== APEX_FORMAT_VERSION) {
    throw new ApexError('PACKAGE_UNSUPPORTED_VERSION', `Unsupported .apx format version ${formatVersion}`);
  }
  const flags = u16(buffer, pos);
  pos += 2;

  const headerLength = u32(buffer, pos);
  pos += 4;
  if (headerLength > 8 * 1024 * 1024 || pos + headerLength > buffer.length) throw new ApexError('PACKAGE_BAD_HEADER', 'Package header is malformed');
  /** @type {Record<string, any>} */
  let header;
  try {
    header = JSON.parse(utf8(buffer.subarray(pos, pos + headerLength)));
  } catch {
    throw new ApexError('PACKAGE_BAD_HEADER', 'Package header is not valid JSON');
  }
  pos += headerLength;

  const payloadOffset = u32(buffer, pos);
  pos += 4;
  const tocLength = u32(buffer, pos);
  pos += 4;
  if (tocLength > 32 * 1024 * 1024 || pos + tocLength > buffer.length) throw new ApexError('PACKAGE_BAD_TOC', 'Package entry table is malformed');
  /** @type {{ payloadLength: number, entries: any[] }} */
  let toc;
  try {
    toc = JSON.parse(utf8(buffer.subarray(pos, pos + tocLength)));
  } catch {
    throw new ApexError('PACKAGE_BAD_TOC', 'Package entry table is not valid JSON');
  }
  pos += tocLength;

  const manifestLength = u32(buffer, pos);
  pos += 4;
  if (manifestLength > 8 * 1024 * 1024 || pos + manifestLength > buffer.length) throw new ApexError('PACKAGE_BAD_HEADER', 'Package manifest is malformed');
  const manifestAml = utf8(buffer.subarray(pos, pos + manifestLength));
  pos += manifestLength;

  if (payloadOffset !== pos) {
    throw new ApexError('PACKAGE_BAD_LAYOUT', `Payload offset mismatch: header declares ${payloadOffset}, layout gives ${pos}`);
  }
  const payloadLength = Number(toc.payloadLength ?? 0);
  if (!Number.isFinite(payloadLength) || payloadLength < 0 || pos + payloadLength > buffer.length) {
    throw new ApexError('PACKAGE_TRUNCATED', 'Package payload extends past the end of the file');
  }
  const payloadStart = pos;
  const payloadEnd = pos + payloadLength;

  /** @type {ApexEntry[]} */
  const entries = [];
  let computed = 0;
  for (const entry of toc.entries ?? []) {
    if (typeof entry.path !== 'string' || !entry.path) throw new ApexError('PACKAGE_BAD_TOC', 'Package entry is missing a path');
    if (entry.path.includes('..') || entry.path.startsWith('/') || entry.path.includes('\0')) {
      throw new ApexError('PACKAGE_UNSAFE_PATH', `Unsafe package entry path "${entry.path}"`);
    }
    if (!Number.isInteger(entry.offset) || entry.offset < 0 || !Number.isInteger(entry.size) || entry.offset + entry.size > payloadLength) {
      throw new ApexError('PACKAGE_BAD_TOC', `Package entry "${entry.path}" points outside the payload`);
    }
    const absolute = payloadStart + entry.offset;
    const data = buffer.subarray(absolute, absolute + entry.size);
    computed += data.length;
    entries.push({ path: entry.path, kind: entry.kind ?? 'resource', offset: entry.offset, size: entry.size, sha256: entry.sha256, data, meta: entry.meta });
  }
  if (computed !== payloadLength) {
    throw new ApexError('PACKAGE_BAD_TOC', `Payload length mismatch: TOC declares ${payloadLength}, entries total ${computed}`);
  }

  if (payloadEnd + 4 > buffer.length) throw new ApexError('PACKAGE_TRUNCATED', 'Package integrity block is truncated');
  const integrityLength = u32(buffer, payloadEnd);
  const integrityStart = payloadEnd + 4;
  if (integrityStart + integrityLength > buffer.length) throw new ApexError('PACKAGE_TRUNCATED', 'Package integrity block is truncated');
  /** @type {Record<string, any>} */
  let integrity;
  try {
    integrity = JSON.parse(utf8(buffer.subarray(integrityStart, integrityStart + integrityLength)));
  } catch {
    throw new ApexError('PACKAGE_INTEGRITY', 'Package integrity block is not valid JSON');
  }

  const trailerOffset = buffer.length - 8 - 12;
  const signatureLength = u32(buffer, trailerOffset);
  const signatureOffset = u64(buffer, trailerOffset + 4);
  if (signatureOffset !== integrityStart + integrityLength) {
    throw new ApexError('PACKAGE_BAD_LAYOUT', 'Signature offset does not match the package layout');
  }
  if (signatureOffset + signatureLength !== trailerOffset) {
    throw new ApexError('PACKAGE_BAD_LAYOUT', 'Signature block does not align with the trailer');
  }
  const signature = signatureLength ? buffer.subarray(signatureOffset, signatureOffset + signatureLength) : null;
  const signingInput = concatBytes(buffer.subarray(0, signatureOffset), u64le(signatureOffset));

  // The AML manifest is deliberately *not* parsed here: parsing untrusted
  // markup is deferred until the signature that covers it has been verified.
  return {
    buffer,
    formatVersion,
    flags,
    header,
    entries,
    manifestAml,
    /** @type {Record<string, any>|null} */
    manifest: null,
    integrity,
    signature,
    signingInput,
    bytes: buffer.length,
  };
}

/**
 * @typedef {object} SignatureVerification
 * @property {boolean} valid
 * @property {boolean} trusted
 * @property {string|null} keyId
 * @property {string|null} reason
 */

/**
 * Verify integrity (SHA-256 per entry, entry root, payload digest) and the
 * Ed25519 signature, before the caller is given a usable package.
 * @param {ReturnType<typeof parsePackage>} pkg
 * @param {{ trustedKeys?: Record<string,string>, allowUnsigned?: boolean, requireTrusted?: boolean }} [opts]
 * @returns {Promise<{ integrity: boolean, signature: SignatureVerification }>}
 */
export async function verifyPackage(pkg, opts = {}) {
  for (const entry of pkg.entries) {
    if (!entry.sha256) throw new ApexError('PACKAGE_INTEGRITY', `Package entry "${entry.path}" has no digest`);
    const digest = await sha256Hex(entry.data);
    if (digest !== entry.sha256) {
      throw new ApexError('PACKAGE_INTEGRITY', `Integrity check failed for "${entry.path}"`, { path: entry.path });
    }
  }

  const expectedRoot = await sha256Hex(new TextEncoder().encode(
    pkg.entries
      .map((e) => `${e.path}\0${e.sha256}`)
      .sort()
      .join('\n')
  ));
  if (pkg.integrity?.entryRoot && pkg.integrity.entryRoot !== expectedRoot) {
    throw new ApexError('PACKAGE_INTEGRITY', 'Package integrity root does not match its entries');
  }

  if (pkg.integrity?.payloadDigest) {
    let total = 0;
    for (const entry of pkg.entries) total += entry.data.length;
    const payload = new Uint8Array(total);
    let offset = 0;
    for (const entry of pkg.entries) {
      payload.set(entry.data, offset);
      offset += entry.data.length;
    }
    const digest = await sha256Hex(payload);
    if (digest !== pkg.integrity.payloadDigest) {
      throw new ApexError('PACKAGE_INTEGRITY', 'Package payload digest does not match');
    }
  }

  /** @type {SignatureVerification} */
  const signature = { valid: false, trusted: false, keyId: null, reason: null };
  if (!pkg.signature) {
    signature.reason = 'PACKAGE_UNSIGNED';
    if (opts.allowUnsigned !== true) {
      throw new ApexError('PACKAGE_UNSIGNED', 'Package is not signed and unsigned packages are not allowed here');
    }
    return { integrity: true, signature };
  }

  const keyId = pkg.header?.signature?.keyId ?? null;
  signature.keyId = keyId;
  const trustStore = opts.trustedKeys ?? null;
  const trustPem = trustStore && keyId ? trustStore[keyId] : undefined;
  const publicKeyPem = trustPem ?? pkg.header?.signature?.publicKey ?? null;
  if (!publicKeyPem) {
    signature.reason = 'PACKAGE_NO_PUBLIC_KEY';
    throw new ApexError('PACKAGE_SIGNATURE_INVALID', 'Package is signed but carries no public key to verify against');
  }

  let valid = false;
  try {
    valid = await ed25519Verify({ publicKeyPem, signature: pkg.signature, data: pkg.signingInput });
  } catch (err) {
    signature.reason = 'PACKAGE_SIGNATURE_ERROR';
    if (err instanceof ApexError) throw err;
    throw new ApexError('PACKAGE_SIGNATURE_INVALID', `Signature verification failed: ${(err && /** @type {any} */ (err).message) || err}`);
  }
  if (!valid) {
    signature.reason = 'PACKAGE_SIGNATURE_INVALID';
    throw new ApexError('PACKAGE_SIGNATURE_INVALID', 'Package signature is invalid: the package was modified after signing');
  }

  signature.valid = true;
  signature.trusted = trustStore ? Boolean(trustPem) : false;
  const requireTrusted = opts.requireTrusted ?? Boolean(trustStore);
  if (requireTrusted && trustStore && !trustPem) {
    signature.reason = 'PACKAGE_UNTRUSTED_KEY';
    throw new ApexError('PACKAGE_UNTRUSTED_KEY', `Package is signed with key "${keyId}" which is not in the trust store`);
  }

  // Only now is the manifest (covered by the signature) parsed.
  pkg.manifest = amlToManifest(parseAml(pkg.manifestAml));
  return { integrity: true, signature };
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/**
 * @typedef {object} RunResult
 * @property {boolean} ok
 * @property {unknown} result
 * @property {{ level: string, message: string }[]} logs
 * @property {number} durationMs
 * @property {{ code: string, message: string }} [error]
 */

/**
 * A verified, loaded APEX application.
 */
export class ApexApp {
  /**
   * @param {Awaited<ReturnType<typeof loadPackage>>} loaded
   */
  constructor(loaded) {
    /** @type {ReturnType<typeof parsePackage>} */
    this.pkg = loaded.pkg;
    /** @type {Record<string, any>} */
    this.manifest = loaded.pkg.manifest;
    /** @type {{ integrity: boolean, signature: SignatureVerification }} */
    this.verification = loaded.verification;
    /** @type {Map<string, Uint8Array>} */
    this.modules = new Map();
    /** @type {Map<string, Uint8Array>} */
    this.resources = new Map();
    /** @type {Map<string, Uint8Array>} */
    this.sourceModules = loaded.sourceModules ?? new Map();
    for (const entry of loaded.pkg.entries) {
      if (/\.(ajs|ats)$/.test(entry.path)) this.modules.set(entry.path, entry.data);
      else this.resources.set(entry.path, entry.data);
    }
    /** @type {Map<string, { exports: any }>} */
    this._cache = new Map();
  }

  /** Package + app identity. */
  get info() {
    const h = this.pkg.header;
    return {
      packageId: h.packageId,
      appId: h.appId,
      name: h.appName,
      version: h.appVersion,
      entry: h.entry,
      target: h.target,
      runtimeVersion: h.runtimeVersion,
      createdAt: h.createdAt,
      bytes: this.pkg.bytes,
      signed: Boolean(this.pkg.signature),
      keyId: h.signature?.keyId ?? null,
    };
  }

  /** Declared capabilities from the manifest. */
  get capabilities() {
    return [...new Set([...(this.manifest.capabilities ?? []), ...(this.manifest.permissions?.capabilities ?? [])])];
  }

  /** Packaged resource paths. */
  listResources() {
    return [...this.resources.keys()];
  }

  /** @param {string} resourcePath @returns {string} */
  readResource(resourcePath) {
    const data = this.resources.get(normalizeResourcePath(resourcePath));
    if (!data) throw new ApexError('RUNTIME_ENTRY_MISSING', `Resource not found in package: ${resourcePath}`);
    return utf8(data);
  }

  /** @param {string} resourcePath @returns {Uint8Array} */
  readResourceBytes(resourcePath) {
    const data = this.resources.get(normalizeResourcePath(resourcePath));
    if (!data) throw new ApexError('RUNTIME_ENTRY_MISSING', `Resource not found in package: ${resourcePath}`);
    return data;
  }

  /**
   * Execute the entry module.
   * @param {{ args?: unknown, grant?: string[], fetchImpl?: typeof fetch }} [options]
   * @returns {Promise<RunResult>}
   */
  async run(options = {}) {
    const declared = new Set(this.capabilities);
    const grant = new Set(options.grant ?? [...declared]);
    /** @param {string} cap */
    const can = (cap) => declared.has(cap) && grant.has(cap);

    /** @type {{ level: string, message: string }[]} */
    const logs = [];
    const record = (level) => (...args) => logs.push({ level, message: args.map(safeString).join(' ') });
    const sandboxConsole = { log: record('log'), info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
    const app = this;

    /** @type {Record<string, any>} */
    const apexApi = {
      runtime: { version: VERSION, type: RUNTIME_TYPE },
      app: { id: this.info.appId, name: this.info.name, version: this.info.version },
      capabilities: [...declared].filter((c) => grant.has(c)),
      has: can,
      readResource: (/** @type {string} */ p) => app.readResource(p),
      readResourceBytes: (/** @type {string} */ p) => app.readResourceBytes(p),
      listResources: () => app.listResources(),
      loadModule: (/** @type {string} */ p) => app._load(p, apexApi, options),
      /** @param {string} url @param {RequestInit} [init] */
      fetch: async (url, init) => {
        if (!can('network.fetch')) throw new ApexError('RUNTIME_CAPABILITY_DENIED', 'Capability "network.fetch" is not granted to this application');
        const fetchImpl = options.fetchImpl ?? globalThis.fetch;
        if (!fetchImpl) throw new ApexError('RUNTIME_EXECUTION_ERROR', 'fetch is not available on this host');
        return fetchImpl(url, init);
      },
      log: sandboxConsole.log,
    };

    const startedAt = now();
    try {
      const exportsValue = this._load(this.pkg.header.entry, apexApi, options);
      let result = exportsValue;
      if (exportsValue && typeof exportsValue === 'object' && typeof exportsValue.run === 'function') {
        result = await exportsValue.run(options.args);
      } else if (typeof exportsValue === 'function') {
        result = await exportsValue(options.args);
      }
      return {
        ok: true,
        result: serialise(result),
        logs,
        durationMs: now() - startedAt,
        capabilities: [...declared].filter((c) => grant.has(c)),
      };
    } catch (err) {
      const apexErr = err instanceof ApexError ? err : null;
      return {
        ok: false,
        error: { code: apexErr?.code ?? 'RUNTIME_EXECUTION_ERROR', message: (err && /** @type {any} */ (err).message) || String(err) },
        logs,
        durationMs: now() - startedAt,
      };
    }
  }

  /**
   * Load (and cache) a package module or resource.
   * @param {string} specifier
   * @param {Record<string, any>} apexApi
   * @param {{ fetchImpl?: typeof fetch }} options
   */
  _load(specifier, apexApi, options) {
    const resolved = this._resolve(specifier);
    const cached = this._cache.get(resolved);
    if (cached) return cached.exports;

    if (resolved.endsWith('.ajson')) {
      const raw = this.resources.get(resolved);
      if (!raw) throw new ApexError('RUNTIME_MODULE_NOT_FOUND', `AJSON resource not found: ${resolved}`);
      /** @type {any} */
      let parsed;
      try {
        const doc = JSON.parse(utf8(raw));
        parsed = doc && typeof doc === 'object' && '$apex' in doc ? doc.data : doc;
      } catch {
        throw new ApexError('RUNTIME_EXECUTION_ERROR', `AJSON resource ${resolved} is not valid JSON`);
      }
      this._cache.set(resolved, { exports: parsed });
      return parsed;
    }

    const bytes = this.modules.get(resolved);
    if (!bytes) throw new ApexError('RUNTIME_MODULE_NOT_FOUND', `Module not found in package: ${resolved}`);

    // Endpoint stubs are resolved against the stored source bundle.
    let moduleBytes = bytes;
    try {
      const parsed = JSON.parse(utf8(bytes));
      if (parsed && parsed.$apex === 'endpoint-stub') {
        const src = this.sourceModules.get(parsed.module ?? resolved);
        if (!src) {
          throw new ApexError('RUNTIME_MODULE_NOT_FOUND', `Endpoint stub "${resolved}" has no source bundle entry (sourceRef ${parsed.sourceRef}); pass sourceBundle to APEX.load`);
        }
        moduleBytes = src;
      }
    } catch (err) {
      if (err instanceof ApexError) throw err;
    }
    const decoded = decodeModule(moduleBytes);
    const module = { exports: /** @type {any} */ ({}) };
    this._cache.set(resolved, module);

    /** @type {Record<string, any>} */
    const globals = {
      module,
      exports: module.exports,
      require: (/** @type {string} */ spec) => this._load(spec, apexApi, options),
      console: { log: apexApi.log, info: apexApi.log, warn: apexApi.log, error: apexApi.log, debug: apexApi.log },
      __apex: apexApi,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      TextEncoder,
      TextDecoder,
      URL,
      Promise,
    };
    const names = Object.keys(globals);
    let factory;
    try {
      // eslint-disable-next-line no-new-func
      factory = new Function(...names, `${decoded.code}\n//# sourceURL=apex/${resolved}`);
    } catch (err) {
      throw new ApexError('RUNTIME_EXECUTION_ERROR', `Module ${resolved} failed to compile: ${(err && /** @type {any} */ (err).message) || err}`);
    }
    factory(...names.map((n) => globals[n]));
    return module.exports;
  }

  /** @param {string} specifier @returns {string} */
  _resolve(specifier) {
    const spec = String(specifier);
    if (this.modules.has(spec) || this.resources.has(spec)) return spec;
    if (spec.startsWith('apex:')) {
      const target = normalizePath(spec.slice(5));
      if (this.modules.has(target) || this.resources.has(target)) return target;
      throw new ApexError('RUNTIME_MODULE_NOT_FOUND', `Cannot require "${specifier}": not packaged`);
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const baseDir = this.pkg.header.entry.includes('/') ? this.pkg.header.entry.slice(0, this.pkg.header.entry.lastIndexOf('/')) : '';
      const target = normalizePath(`${baseDir}/${spec}`);
      const candidates = [target, `${target}.ajs`, `${target}.ats`, `${target}/index.ajs`];
      for (const candidate of candidates) {
        if (this.modules.has(candidate) || this.resources.has(candidate)) return candidate;
      }
    }
    const normalized = normalizePath(spec);
    if (this.modules.has(normalized) || this.resources.has(normalized)) return normalized;
    throw new ApexError('RUNTIME_MODULE_NOT_FOUND', `Cannot require "${specifier}": only package-local modules are available in APEX.js`);
  }
}

/**
 * @param {ArrayBuffer|Uint8Array} input
 * @param {{ trustedKeys?: Record<string,string>, allowUnsigned?: boolean, runtimeVersion?: string }} [opts]
 */
export async function loadPackage(input, opts = {}) {
  const pkg = parsePackage(input);
  const verification = await verifyPackage(pkg, opts);
  const required = String(pkg.header.runtimeVersion ?? '1.0.0');
  const host = opts.runtimeVersion ?? VERSION;
  if (major(required) !== major(host)) {
    throw new ApexError('RUNTIME_INCOMPATIBLE', `Package requires APEX Runtime ${required} but this host provides ${host}`);
  }
  const modules = pkg.entries.filter((e) => /\.(ajs|ats)$/.test(e.path));

  // Resolve endpoint stubs against an optional source bundle.
  /** @type {Map<string, Uint8Array>} */
  const sourceModules = new Map();
  let bundle = opts.sourceBundle ?? null;
  if (bundle) {
    if (typeof bundle === 'string') {
      try { bundle = JSON.parse(bundle); } catch { bundle = null; }
    } else if (bundle instanceof ArrayBuffer) {
      try { bundle = JSON.parse(new TextDecoder().decode(bundle)); } catch { bundle = null; }
    } else if (bundle instanceof Uint8Array) {
      try { bundle = JSON.parse(new TextDecoder().decode(bundle)); } catch { bundle = null; }
    }
    if (bundle && bundle.modules) {
      for (const [p, b64] of Object.entries(bundle.modules)) {
        sourceModules.set(p, base64Decode(String(b64)));
      }
    }
  }

  if (!modules.some((e) => e.path === pkg.header.entry)) {
    throw new ApexError(
      'RUNTIME_MODULE_UNSUPPORTED',
      modules.length === 0
        ? `Package entry "${pkg.header.entry}" is not a JavaScript module: ${pkg.header.target} packages need the native APEX Runtime`
        : `Package entry "${pkg.header.entry}" is missing from the module table`
    );
  }
  return { pkg, verification, sourceModules };
}

const APEX = {
  VERSION,
  RUNTIME_TYPE,
  ApexApp,
  ApexError,
  parsePackage,
  verifyPackage,
  loadPackage,
  parseAml,
  amlToManifest,
  decodeModule,
  base64Decode,
  base64Encode,
  /**
   * Fetch (or accept) a package, verify it, and return a runnable app.
   * @param {string|ArrayBuffer|Uint8Array} source URL, ArrayBuffer or bytes
   * @param {{ token?: string, trustedKeys?: Record<string,string>, allowUnsigned?: boolean, requireTrusted?: boolean, fetchImpl?: typeof fetch, runtimeVersion?: string, headers?: Record<string,string> }} [opts]
   * @returns {Promise<ApexApp>}
   */
  async load(source, opts = {}) {
    let input = source;
    if (typeof source === 'string') {
      const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
      if (!fetchImpl) throw new ApexError('RUNTIME_FETCH_FAILED', 'No fetch implementation available to load the package');
      /** @type {Record<string,string>} */
      const headers = { accept: 'application/vnd.apx.package, application/octet-stream', ...(opts.headers ?? {}) };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      const response = await fetchImpl(source, { headers });
      if (!response.ok) {
        throw new ApexError('RUNTIME_FETCH_FAILED', `Could not fetch the package: HTTP ${response.status}`, { status: response.status, url: source });
      }
      input = new Uint8Array(await response.arrayBuffer());

      // Endpoint-stub packages resolve their compiled modules from a sidecar
      // source bundle. Fetch it best-effort when not explicitly provided.
      if (!opts.sourceBundle) {
        try {
          const text = new TextDecoder().decode(input);
          if (text.includes('"$apex":"endpoint-stub"')) {
            const bundleUrl = String(source).replace(/\/package(\?|$)/, '/source-bundle$1');
            if (bundleUrl !== source) {
              const bundleHeaders = { accept: 'application/json', ...(opts.headers ?? {}) };
              if (opts.token) bundleHeaders.authorization = `Bearer ${opts.token}`;
              const bundleResponse = await fetchImpl(bundleUrl, { headers: bundleHeaders });
              if (bundleResponse.ok) {
                opts = { ...opts, sourceBundle: new Uint8Array(await bundleResponse.arrayBuffer()) };
              }
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
    const loaded = await loadPackage(/** @type {any} */ (input), opts);
    return new ApexApp(loaded);
  },
  /**
   * Verify without loading modules.
   * @param {ArrayBuffer|Uint8Array} input
   * @param {{ trustedKeys?: Record<string,string>, allowUnsigned?: boolean }} [opts]
   */
  async verify(input, opts = {}) {
    const pkg = parsePackage(input);
    const verification = await verifyPackage(pkg, opts);
    return {
      packageId: pkg.header.packageId,
      appId: pkg.header.appId,
      version: pkg.header.appVersion,
      bytes: pkg.bytes,
      entries: pkg.entries.length,
      integrity: verification.integrity,
      signature: verification.signature,
    };
  },
  /** Structural inspection without verification (do not trust the result). */
  inspect: parsePackage,
};

export default APEX;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** @param {string} p */
function normalizePath(p) {
  /** @type {string[]} */ const parts = [];
  for (const seg of String(p).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/** @param {string} p */
function normalizeResourcePath(p) {
  return String(p).replace(/^\.\//, '');
}

/** @param {string} version */
function major(version) {
  return String(version).split('.')[0];
}

function now() {
  const perf = /** @type {any} */ (globalThis).performance;
  return perf?.now ? perf.now() : Date.now();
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

/** @param {unknown} value */
function safeString(value) {
  if (typeof value === 'string') return value;
  try {
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  } catch {
    return String(value);
  }
}
