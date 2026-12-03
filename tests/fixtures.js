/**
 * tests/fixtures.js — tiny but *valid* binary fixtures.
 *
 * These are real, structurally valid DEX / ELF / WASM artifacts (built by hand)
 * so the format codecs are exercised against genuine headers rather than mock
 * data.
 */
import crypto from 'node:crypto';
import { crc32 } from '../formats/zip.js';
import { adler32 } from '../formats/dev.js';

/**
 * Minimal DEX file declaring one class: Lcom/example/Main;
 * @param {string} [descriptor]
 * @returns {Buffer}
 */
export function makeDex(descriptor = 'Lcom/example/Main;') {
  const stringData = Buffer.concat([uleb128(descriptor.length), Buffer.from(descriptor, 'utf8'), Buffer.from([0])]);
  const headerSize = 0x70;
  const stringIdsOff = headerSize;
  const typeIdsOff = stringIdsOff + 4;
  const classDefsOff = typeIdsOff + 4;
  const dataOff = classDefsOff + 32;
  const fileSize = dataOff + stringData.length;

  const buf = Buffer.alloc(fileSize);
  buf.write('dex\n035\0', 0, 'latin1');
  buf.writeUInt32LE(fileSize, 32);
  buf.writeUInt32LE(headerSize, 36);
  buf.writeUInt32LE(0x12345678, 40);
  // link / map
  buf.writeUInt32LE(0, 44);
  buf.writeUInt32LE(0, 48);
  buf.writeUInt32LE(0, 52);
  // string ids
  buf.writeUInt32LE(1, 56);
  buf.writeUInt32LE(stringIdsOff, 60);
  // type ids
  buf.writeUInt32LE(1, 64);
  buf.writeUInt32LE(typeIdsOff, 68);
  // proto / field / method
  for (const off of [72, 76, 80, 84, 88, 92]) buf.writeUInt32LE(0, off);
  // class defs
  buf.writeUInt32LE(1, 96);
  buf.writeUInt32LE(classDefsOff, 100);
  // data
  buf.writeUInt32LE(stringData.length, 104);
  buf.writeUInt32LE(dataOff, 108);

  buf.writeUInt32LE(dataOff, stringIdsOff); // string_ids[0] → data
  buf.writeUInt32LE(0, typeIdsOff); // type_ids[0] → string 0
  // class_def: class_idx 0, access 1, superclass NO_INDEX, rest 0
  buf.writeUInt32LE(0, classDefsOff);
  buf.writeUInt32LE(1, classDefsOff + 4);
  buf.writeUInt32LE(0xffffffff, classDefsOff + 8);
  stringData.copy(buf, dataOff);

  // checksum + SHA-1 signature (both required by the DEX spec)
  const signature = crypto.createHash('sha1').update(buf.subarray(32)).digest();
  signature.copy(buf, 12);
  buf.writeUInt32LE(adler32(buf, 12), 8);
  return buf;
}

/** @param {number} value */
function uleb128(value) {
  /** @type {number[]} */
  const bytes = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

/**
 * Minimal 64-bit little-endian ELF shared object header (ET_DYN, x86-64).
 * @param {{ machine?: number, elfClass?: 1|2 }} [opts]
 */
export function makeElf(opts = {}) {
  const elfClass = opts.elfClass ?? 2;
  const machine = opts.machine ?? 62;
  const size = elfClass === 2 ? 64 : 52;
  const buf = Buffer.alloc(size);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  buf[4] = elfClass;
  buf[5] = 1; // little endian
  buf[6] = 1; // version
  buf.writeUInt16LE(3, 16); // ET_DYN
  buf.writeUInt16LE(machine, 18);
  buf.writeUInt32LE(1, 20); // version
  if (elfClass === 2) {
    buf.writeBigUInt64LE(0n, 0x28); // shoff
    buf.writeUInt16LE(64, 0x3a); // shentsize
    buf.writeUInt16LE(0, 0x3c); // shnum
  } else {
    buf.writeUInt32LE(0, 0x20);
    buf.writeUInt16LE(40, 0x2e);
    buf.writeUInt16LE(0, 0x30);
  }
  return buf;
}

/**
 * Minimal valid WebAssembly module: magic, version, one empty type section.
 */
export function makeWasm() {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00]);
}

/**
 * Build a ZIP buffer from path→content pairs.
 * @param {Record<string, string|Buffer>} files
 */
export function makeZip(files) {
  // Imported lazily to keep the fixture module dependency-free at import time.
  const { writeZip } = requireZipWriter();
  return writeZip(
    Object.entries(files).map(([name, data]) => ({ name, data })),
    { deterministicTime: true }
  );
}

function requireZipWriter() {
  return { writeZip: zipWriter };
}

import { writeZip as zipWriter } from '../formats/zip.js';
export { crc32 };
