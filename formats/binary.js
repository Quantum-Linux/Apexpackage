/**
 * formats/binary.js — minimal, dependency free binary reader/writer used by all
 * APEX binary formats (.apex, .dev, .awasm, .alib) and by the ZIP codec.
 */
import { createHash } from 'node:crypto';

export class ByteWriter {
  constructor() {
    /** @type {Buffer[]} */
    this.parts = [];
    this.length = 0;
  }
  /** @param {Buffer|Uint8Array} buf */
  bytes(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.length) {
      this.parts.push(b);
      this.length += b.length;
    }
    return this;
  }
  u8(v) {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(v & 0xff, 0);
    return this.bytes(b);
  }
  u16(v) {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16LE(v & 0xffff, 0);
    return this.bytes(b);
  }
  u32(v) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v >>> 0, 0);
    return this.bytes(b);
  }
  u64(v) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(v), 0);
    return this.bytes(b);
  }
  /** Length prefixed (u32) UTF-8 string. */
  str(s) {
    const b = Buffer.from(String(s), 'utf8');
    this.u32(b.length);
    return this.bytes(b);
  }
  /** u16 length prefixed UTF-8 string (used inside the entry table). */
  str16(s) {
    const b = Buffer.from(String(s), 'utf8');
    if (b.length > 0xffff) throw new RangeError('string too long for u16 prefix');
    this.u16(b.length);
    return this.bytes(b);
  }
  /** @returns {Buffer} */
  finish() {
    return Buffer.concat(this.parts, this.length);
  }
}

export class ByteReader {
  /** @param {Buffer} buf */
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  get remaining() {
    return this.buf.length - this.pos;
  }
  need(n) {
    if (this.pos + n > this.buf.length) {
      throw new RangeError(`unexpected end of data at offset ${this.pos} (needed ${n} bytes)`);
    }
  }
  u8() {
    this.need(1);
    return this.buf.readUInt8(this.pos++);
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return Number(v);
  }
  bytes(n) {
    this.need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  str() {
    const n = this.u32();
    return this.bytes(n).toString('utf8');
  }
  str16() {
    const n = this.u16();
    return this.bytes(n).toString('utf8');
  }
  /** Seek relative/absolute support (needed to slice payloads). */
  seek(pos) {
    if (pos < 0 || pos > this.buf.length) throw new RangeError(`seek out of range: ${pos}`);
    this.pos = pos;
    return this;
  }
}

/** @param {Buffer|string} data */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {Buffer|string} data */
export function sha256Raw(data) {
  return createHash('sha256').update(data).digest();
}

/** Constant time buffer comparison. */
export function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export const KB = 1024;
export const MB = 1024 * 1024;
