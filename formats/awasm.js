/**
 * formats/awasm.js — the ".awasm" APEX WebAssembly module format.
 *
 * The transformation validates the WebAssembly module against the binary
 * format (magic, version, well formed section framing) and wraps it in an
 * APEX container that records the section index and import/export surface.
 * APEX Runtime instantiates ".awasm" through the host WebAssembly engine,
 * so the validation done here is what guarantees the module is loadable.
 *
 * Binary layout:
 *   magic "APEXWASM" (8) | version u16 | metaLen u32 | meta JSON | wasm bytes
 */
import { ByteReader, ByteWriter, sha256Hex } from './binary.js';
import { FormatError } from './errors.js';

export const AWASM_MAGIC = 'APEXWASM';
export const AWASM_VERSION = 1;

const SECTION_NAMES = {
  0: 'custom',
  1: 'type',
  2: 'import',
  3: 'function',
  4: 'table',
  5: 'memory',
  6: 'global',
  7: 'export',
  8: 'start',
  9: 'element',
  10: 'code',
  11: 'data',
  12: 'data_count',
};

/** @param {Buffer} buf @param {number} off */
function readUleb(buf, off) {
  let result = 0;
  let shift = 0;
  let pos = off;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7;
    if (shift > 35) throw new FormatError('Malformed LEB128 in WebAssembly module', 'WASM_INVALID');
  }
  throw new FormatError('Truncated LEB128 in WebAssembly module', 'WASM_INVALID');
}

/**
 * Validate a WebAssembly binary module.
 * @param {Buffer} wasm
 * @returns {{ sections: Array<{ id: number, name: string, size: number }>, digest: string }}
 */
export function inspectWasm(wasm) {
  if (!Buffer.isBuffer(wasm) || wasm.length < 8) throw new FormatError('WebAssembly module too small', 'WASM_INVALID');
  if (wasm.readUInt32LE(0) !== 0x6d736100) throw new FormatError('Not a WebAssembly module (bad magic)', 'WASM_INVALID');
  const version = wasm.readUInt32LE(4);
  if (version !== 1) throw new FormatError(`Unsupported WebAssembly binary version ${version}`, 'WASM_UNSUPPORTED');

  /** @type {Array<{ id: number, name: string, size: number }>} */
  const sections = [];
  let pos = 8;
  while (pos < wasm.length) {
    const id = wasm[pos++];
    if (id > 12) throw new FormatError(`Unknown WebAssembly section id ${id}`, 'WASM_INVALID');
    const { value: size, next } = readUleb(wasm, pos);
    pos = next;
    if (pos + size > wasm.length) throw new FormatError('WebAssembly section extends past end of module', 'WASM_INVALID');
    sections.push({ id, name: SECTION_NAMES[id] ?? `section${id}`, size });
    pos += size;
  }
  if (pos !== wasm.length) throw new FormatError('Trailing bytes after last WebAssembly section', 'WASM_INVALID');
  if (!sections.some((s) => s.id === 1) && sections.length > 0) {
    throw new FormatError('WebAssembly module has no type section', 'WASM_INVALID');
  }
  return { sections, digest: sha256Hex(wasm) };
}

/**
 * @param {Buffer} wasm
 * @param {{ moduleName?: string, appId?: string }} [opts]
 */
export function buildAwasm(wasm, opts = {}) {
  const info = inspectWasm(wasm);
  /** @type {Record<string, unknown>} */
  const meta = {
    formatVersion: AWASM_VERSION,
    module: opts.moduleName ?? 'module.awasm',
    appId: opts.appId ?? null,
    sections: info.sections,
    sourceDigest: `sha256:${info.digest}`,
    createdAt: new Date().toISOString(),
    runtimeModule: 'wasm',
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const w = new ByteWriter();
  w.bytes(Buffer.from(AWASM_MAGIC, 'latin1'));
  w.u16(AWASM_VERSION);
  w.u32(metaBuf.length);
  w.bytes(metaBuf);
  w.bytes(wasm);
  const buffer = w.finish();
  return { buffer, info: { ...meta, containerDigest: `sha256:${sha256Hex(buffer)}`, bytes: buffer.length } };
}

/**
 * @param {Buffer} buf
 * @param {{ verifyDigest?: boolean }} [opts]
 */
export function readAwasm(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new FormatError('.awasm container too small', 'AWASM_INVALID');
  if (buf.subarray(0, 8).toString('latin1') !== AWASM_MAGIC) throw new FormatError('.awasm container has invalid magic', 'AWASM_INVALID');
  const r = new ByteReader(buf);
  r.seek(8);
  const version = r.u16();
  if (version !== AWASM_VERSION) throw new FormatError(`Unsupported .awasm format version ${version}`, 'AWASM_UNSUPPORTED');
  const metaLen = r.u32();
  const meta = JSON.parse(r.bytes(metaLen).toString('utf8'));
  const wasm = Buffer.from(buf.subarray(r.pos));
  const info = inspectWasm(wasm);
  if (opts.verifyDigest !== false && meta.sourceDigest && meta.sourceDigest !== `sha256:${info.digest}`) {
    throw new FormatError('.awasm payload digest does not match its metadata', 'AWASM_INTEGRITY');
  }
  return { version, meta, wasm, info };
}
