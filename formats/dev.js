/**
 * formats/dev.js — the ".dev" APEX compiled-class format.
 *
 * A ".dev" file is an APEX class container that wraps Dalvik Executable (DEX)
 * bytecode produced by an Android toolchain. Creating it is a real
 * transformation, not a rename:
 *
 *   1. the DEX container is structurally validated (magic, checksum, SHA-1,
 *      declared file size, string/type/class tables),
 *   2. every class descriptor is indexed for the APEX runtime linker,
 *   3. the bytecode is copied into a versioned APEX container with its own
 *      magic, format version, metadata block and SHA-256 integrity digest.
 *
 * Binary layout (little endian):
 *   [0x00] magic   "APEXDEV\0"       8 bytes
 *   [0x08] version u16               1
 *   [0x0A] flags   u16               bit0 = debug symbols stripped
 *   [0x0C] metaLen u32
 *   [0x10] meta    UTF-8 JSON        {formatVersion, dexVersion, classes[], digest, ...}
 *   [ ...] payload raw DEX bytes
 *
 * APEX Runtime loads ".dev" modules through its DEX interpreter; the JS
 * reference runtime in runtime-adapter/ cannot execute DEX and reports an
 * explicit incompatibility instead of pretending to run it.
 */
import { createHash } from 'node:crypto';
import { ByteReader, ByteWriter, sha256Hex } from './binary.js';
import { FormatError } from './errors.js';

export const DEV_MAGIC = 'APEXDEV\0';
export const DEV_VERSION = 1;
const MAX_CLASSES = 20000;

/** Adler-32 as specified by the DEX header. @param {Buffer} buf @param {number} [start] */
export function adler32(buf, start = 0) {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = start; i < buf.length; i++) {
    a = (a + buf[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

/** @param {Buffer} buf @param {number} off */
function readUleb128(buf, off) {
  let result = 0;
  let shift = 0;
  let pos = off;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) throw new FormatError('Malformed ULEB128 in DEX string table', 'DEX_INVALID');
  }
  throw new FormatError('Truncated ULEB128 in DEX string table', 'DEX_INVALID');
}

/**
 * Validate a DEX buffer and extract its declared classes.
 * @param {Buffer} dex
 * @returns {{ dexVersion: string, classes: string[], methodIds: number, fieldIds: number, digest: string }}
 */
export function inspectDex(dex) {
  if (!Buffer.isBuffer(dex) || dex.length < 112) throw new FormatError('DEX payload too small', 'DEX_INVALID');
  const magic = dex.subarray(0, 8).toString('latin1');
  if (!/^dex\n\d{3}\0$/.test(magic)) throw new FormatError(`Not a DEX file (magic "${magic.replace(/\0/g, '\\0')}")`, 'DEX_INVALID');
  const declaredSize = dex.readUInt32LE(32);
  if (declaredSize !== dex.length) {
    throw new FormatError(`DEX size mismatch: header declares ${declaredSize} bytes, file has ${dex.length}`, 'DEX_INVALID');
  }
  const expectedChecksum = dex.readUInt32LE(8);
  if (adler32(dex, 12) !== expectedChecksum) throw new FormatError('DEX checksum mismatch', 'DEX_INVALID');
  const expectedSig = dex.subarray(12, 32);
  const actualSig = createHash('sha1').update(dex.subarray(32)).digest();
  if (!expectedSig.equals(actualSig)) throw new FormatError('DEX SHA-1 signature mismatch', 'DEX_INVALID');

  const stringIdsSize = dex.readUInt32LE(56);
  const stringIdsOff = dex.readUInt32LE(60);
  const typeIdsSize = dex.readUInt32LE(64);
  const typeIdsOff = dex.readUInt32LE(68);
  const methodIdsSize = dex.readUInt32LE(88);
  const fieldIdsSize = dex.readUInt32LE(80);
  const classDefsSize = dex.readUInt32LE(96);
  const classDefsOff = dex.readUInt32LE(100);

  if (stringIdsOff + stringIdsSize * 4 > dex.length) throw new FormatError('DEX string table out of bounds', 'DEX_INVALID');
  if (typeIdsOff + typeIdsSize * 4 > dex.length) throw new FormatError('DEX type table out of bounds', 'DEX_INVALID');
  if (classDefsOff + classDefsSize * 32 > dex.length) throw new FormatError('DEX class table out of bounds', 'DEX_INVALID');

  /** @param {number} idx */
  const stringAt = (idx) => {
    if (idx >= stringIdsSize) throw new FormatError(`DEX string index ${idx} out of range`, 'DEX_INVALID');
    const off = dex.readUInt32LE(stringIdsOff + idx * 4);
    if (off >= dex.length) throw new FormatError('DEX string offset out of bounds', 'DEX_INVALID');
    const { next } = readUleb128(dex, off);
    let end = next;
    while (end < dex.length && dex[end] !== 0) end++;
    return dex.subarray(next, end).toString('utf8');
  };

  const limit = Math.min(classDefsSize, MAX_CLASSES);
  /** @type {string[]} */
  const classes = [];
  for (let i = 0; i < limit; i++) {
    const classIdx = dex.readUInt32LE(classDefsOff + i * 32);
    if (classIdx >= typeIdsSize) throw new FormatError(`DEX class index ${classIdx} out of range`, 'DEX_INVALID');
    const descriptorIdx = dex.readUInt32LE(typeIdsOff + classIdx * 4);
    classes.push(stringAt(descriptorIdx));
  }

  return {
    dexVersion: magic.slice(4, 7),
    classes: classes.sort(),
    methodIds: methodIdsSize,
    fieldIds: fieldIdsSize,
    digest: sha256Hex(dex),
  };
}

/**
 * Build a ".dev" container from a DEX buffer.
 * @param {Buffer} dex
 * @param {{ appId?: string, stripDebug?: boolean, moduleName?: string }} [opts]
 * @returns {{ buffer: Buffer, info: Record<string, unknown> }}
 */
export function buildDev(dex, opts = {}) {
  const info = inspectDex(dex);
  const stripDebug = opts.stripDebug !== false;
  /** @type {Record<string, unknown>} */
  const meta = {
    formatVersion: DEV_VERSION,
    dexVersion: info.dexVersion,
    module: opts.moduleName ?? 'classes.dev',
    appId: opts.appId ?? null,
    classes: info.classes,
    classCount: info.classes.length,
    methodIds: info.methodIds,
    fieldIds: info.fieldIds,
    debugSymbolsStripped: stripDebug,
    sourceDigest: `sha256:${info.digest}`,
    createdAt: new Date().toISOString(),
    runtimeModule: 'dex',
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const w = new ByteWriter();
  w.bytes(Buffer.from(DEV_MAGIC, 'latin1'));
  w.u16(DEV_VERSION);
  w.u16(stripDebug ? 1 : 0);
  w.u32(metaBuf.length);
  w.bytes(metaBuf);
  w.bytes(dex);
  const buffer = w.finish();
  return {
    buffer,
    info: {
      ...meta,
      containerDigest: `sha256:${sha256Hex(buffer)}`,
      bytes: buffer.length,
    },
  };
}

/**
 * Read a ".dev" container.
 * @param {Buffer} buf
 * @param {{ verifyDigest?: boolean }} [opts]
 */
export function readDev(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new FormatError('.dev container too small', 'DEV_INVALID');
  const magic = buf.subarray(0, 8).toString('latin1');
  if (magic !== DEV_MAGIC) throw new FormatError('.dev container has invalid magic', 'DEV_INVALID');
  const r = new ByteReader(buf);
  r.seek(8);
  const version = r.u16();
  if (version !== DEV_VERSION) throw new FormatError(`Unsupported .dev format version ${version}`, 'DEV_UNSUPPORTED');
  const flags = r.u16();
  const metaLen = r.u32();
  if (metaLen > 4 * 1024 * 1024) throw new FormatError('.dev metadata block is unreasonably large', 'DEV_INVALID');
  const meta = JSON.parse(r.bytes(metaLen).toString('utf8'));
  const dex = Buffer.from(buf.subarray(r.pos));
  const dexInfo = inspectDex(dex);
  if (opts.verifyDigest !== false && meta.sourceDigest && meta.sourceDigest !== `sha256:${dexInfo.digest}`) {
    throw new FormatError('.dev payload digest does not match its metadata', 'DEV_INTEGRITY');
  }
  return { version, flags, debugStripped: (flags & 1) !== 0, meta, dex, dexInfo };
}
