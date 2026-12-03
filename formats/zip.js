/**
 * formats/zip.js — dependency free ZIP reader/writer (deflate + store).
 *
 * Written locally so the build engine works identically on a server, in a
 * container, and inside Android developer environments (Acode / Spck) where
 * native addons and heavy toolchains are unavailable.
 *
 * Safety: the reader does NOT trust archive metadata. It reads sizes from the
 * central directory (authoritative), refuses ZIP64, and returns raw entry data
 * for the caller (security/archive-guard.js) to validate before extraction.
 */
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_MARKER = 0xffffffff;

/** @type {Int32Array|null} */
let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  CRC_TABLE = t;
  return t;
}

/** @param {Buffer} buf */
export function crc32(buf) {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @typedef {object} ZipEntry
 * @property {string} name normalised POSIX path inside the archive
 * @property {boolean} isDirectory
 * @property {number} method 0 = store, 8 = deflate
 * @property {number} compressedSize
 * @property {number} uncompressedSize
 * @property {number} crc32
 * @property {number} externalAttributes raw central directory attributes
 * @property {number} flags
 * @property {Buffer} data decompressed bytes (empty for directories)
 */

/**
 * Read a ZIP archive held fully in memory.
 * Entry data is decompressed eagerly with a hard output cap so a zip bomb
 * cannot exhaust memory before validation runs.
 *
 * @param {Buffer} buf
 * @param {{ maxEntries?: number, maxEntryBytes?: number, maxTotalBytes?: number, strictCrc?: boolean }} [opts]
 * @returns {{ entries: ZipEntry[], comment: string }}
 */
export function readZip(buf, opts = {}) {
  const maxEntries = opts.maxEntries ?? 20000;
  const maxEntryBytes = opts.maxEntryBytes ?? 209715200;
  const maxTotalBytes = opts.maxTotalBytes ?? 419430400;
  const strictCrc = opts.strictCrc !== false;

  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('Archive is empty or too small to be a ZIP file');
  if (buf.readUInt32LE(0) !== LFH_SIG && findEocd(buf) < 0) throw new ZipError('Not a ZIP archive (missing ZIP signatures)');

  const eocd = findEocd(buf);
  if (eocd < 0) throw new ZipError('ZIP end-of-central-directory record not found (truncated archive?)');

  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const commentLen = buf.readUInt16LE(eocd + 20);

  if (total === 0xffff || cdOffset === ZIP64_MARKER || cdSize === ZIP64_MARKER) {
    throw new ZipError('ZIP64 archives are not supported — re-create the archive without ZIP64');
  }
  if (total > maxEntries) throw new ZipError(`Archive contains ${total} entries which exceeds the limit of ${maxEntries}`);
  if (cdOffset + cdSize > buf.length) throw new ZipError('Corrupt ZIP: central directory extends past end of file');

  const entries = [];
  let p = cdOffset;
  let totalOut = 0;

  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length) throw new ZipError('Corrupt ZIP: truncated central directory');
    if (buf.readUInt32LE(p) !== CDH_SIG) throw new ZipError(`Corrupt ZIP: bad central directory signature at entry ${i}`);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const externalAttributes = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
    const name = decodeName(nameBytes, flags);
    p += 46 + nameLen + extraLen + commentLength;

    if (compressedSize === ZIP64_MARKER || uncompressedSize === ZIP64_MARKER) {
      throw new ZipError(`ZIP64 entry "${name}" is not supported`);
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new ZipError(`Entry "${name}" expands to ${uncompressedSize} bytes which exceeds the ${maxEntryBytes} byte limit`);
    }
    totalOut += uncompressedSize;
    if (totalOut > maxTotalBytes) throw new ZipError(`Archive contents exceed the ${maxTotalBytes} byte total limit`);

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new ZipError(`Corrupt ZIP: bad local header for "${name}"`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > buf.length) throw new ZipError(`Corrupt ZIP: entry "${name}" data is truncated`);

    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const isDirectory = name.endsWith('/');
    let data = Buffer.alloc(0);

    if (!isDirectory && uncompressedSize > 0) {
      // A sane compressor never exceeds ~1032:1; refuse absurd ratios early.
      if (compressedSize > 0 && uncompressedSize / compressedSize > 1200) {
        throw new ZipError(`Entry "${name}" has a suspicious compression ratio (${Math.round(uncompressedSize / compressedSize)}:1)`);
      }
      try {
        if (method === 0) {
          data = Buffer.from(raw);
        } else if (method === 8) {
          data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, uncompressedSize) });
        } else {
          throw new ZipError(`Entry "${name}" uses unsupported compression method ${method}`);
        }
      } catch (err) {
        if (err instanceof ZipError) throw err;
        throw new ZipError(`Failed to decompress "${name}": ${(err && err.message) || err}`);
      }
      if (data.length !== uncompressedSize) {
        throw new ZipError(`Entry "${name}" size mismatch: expected ${uncompressedSize}, got ${data.length}`);
      }
      if (strictCrc && crc32(data) !== crc) {
        throw new ZipError(`Entry "${name}" failed CRC check`);
      }
    }

    entries.push({
      name,
      isDirectory,
      method,
      compressedSize,
      uncompressedSize,
      crc32: crc,
      externalAttributes,
      flags,
      data,
    });
  }

  const comment = commentLen ? buf.subarray(eocd + 22, eocd + 22 + commentLen).toString('utf8') : '';
  return { entries, comment };
}

/**
 * Detect whether a buffer looks like a ZIP archive (used for magic sniffing).
 * @param {Buffer} buf
 */
export function isZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  return buf.readUInt32LE(0) === LFH_SIG || findEocd(buf) >= 0;
}

/**
 * @param {Buffer} buf
 * @returns {number} offset of the EOCD record, or -1
 */
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * @param {Buffer} nameBytes
 * @param {number} flags
 */
function decodeName(nameBytes, flags) {
  // Bit 11 = UTF-8. Otherwise the spec nominally says CP437; APEX treats
  // CP437 as latin1 which preserves byte values for ASCII names.
  const utf8 = (flags & 0x800) !== 0;
  return nameBytes.toString(utf8 ? 'utf8' : 'latin1');
}

export class ZipError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ZipError';
    this.code = 'ZIP_INVALID';
  }
}

/**
 * Write a ZIP archive from in-memory entries.
 * @param {Array<{ name: string, data?: Buffer|string, mode?: number, directory?: boolean }>} entries
 * @param {{ compressionLevel?: number, comment?: string, deterministicTime?: boolean }} [opts]
 * @returns {Buffer}
 */
export function writeZip(entries, opts = {}) {
  const level = opts.compressionLevel ?? 6;
  const time = opts.deterministicTime === false ? new Date() : new Date(Date.UTC(2024, 0, 1, 0, 0, 0));
  const { dosTime, dosDate } = toDosTime(time);
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const isDir = entry.directory === true || entry.name.endsWith('/');
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const crc = crc32(data);
    let method = 0;
    let payload = data;
    if (!isDir && data.length > 64) {
      const deflated = zlib.deflateRawSync(data, { level });
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LFH_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CDH_SIG, 0);
    central.writeUInt16LE(0x0314, 4); // made by: unix, v2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    const mode = entry.mode ?? (isDir ? 0o40755 : 0o100644);
    central.writeUInt32LE(((mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const cd = Buffer.concat(centrals);
  const commentBuf = Buffer.from(opts.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);

  return Buffer.concat([...locals, cd, eocd, commentBuf]);
}

/** @param {Date} d */
function toDosTime(d) {
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  const dosDate = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { dosTime, dosDate };
}
