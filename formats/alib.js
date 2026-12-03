/**
 * formats/alib.js — the ".alib" APEX native library format.
 *
 * A ".alib" wraps an ELF shared object. Building it performs real analysis:
 * the ELF ident/header is validated, target architecture and ABI are derived
 * from the machine/class fields, and the section table is indexed so APEX
 * Runtime can pick the correct library for the host ABI before dlopen.
 * The container records that metadata next to an unmodified ELF payload.
 *
 * Binary layout:
 *   magic "APEXLIB\0" (8) | version u16 | metaLen u32 | meta JSON | elf bytes
 */
import { ByteReader, ByteWriter, sha256Hex } from './binary.js';
import { FormatError } from './errors.js';

export const ALIB_MAGIC = 'APEXLIB\0';
export const ALIB_VERSION = 1;

const MACHINES = /** @type {Record<number, string>} */ ({
  3: 'x86',
  8: 'mips',
  20: 'ppc',
  21: 'ppc64',
  40: 'arm',
  62: 'x86_64',
  183: 'aarch64',
  243: 'riscv',
});

/**
 * Parse an ELF object header + section table.
 * @param {Buffer} elf
 */
export function inspectElf(elf) {
  if (!Buffer.isBuffer(elf) || elf.length < 52) throw new FormatError('ELF payload too small', 'ELF_INVALID');
  if (elf[0] !== 0x7f || elf[1] !== 0x45 || elf[2] !== 0x4c || elf[3] !== 0x46) {
    throw new FormatError('Not an ELF shared object (bad magic)', 'ELF_INVALID');
  }
  const elfClass = elf[4];
  // ELF32 headers are 52 bytes, ELF64 headers are 64 bytes.
  if (elfClass === 2 && elf.length < 64) throw new FormatError('ELF64 payload too small', 'ELF_INVALID');
  if (elfClass === 1 && elf.length < 52) throw new FormatError('ELF32 payload too small', 'ELF_INVALID');
  const endian = elf[5];
  if (elfClass !== 1 && elfClass !== 2) throw new FormatError(`Unsupported ELF class ${elfClass}`, 'ELF_INVALID');
  if (endian !== 1 && endian !== 2) throw new FormatError(`Unsupported ELF endianness ${endian}`, 'ELF_INVALID');
  const is64 = elfClass === 2;
  const little = endian === 1;
  const read16 = (/** @type {number} */ o) => (little ? elf.readUInt16LE(o) : elf.readUInt16BE(o));
  const read32 = (/** @type {number} */ o) => (little ? elf.readUInt32LE(o) : elf.readUInt32BE(o));

  const type = read16(16);
  const machine = read16(18);
  const shoff = is64 ? Number(little ? elf.readBigUInt64LE(0x28) : elf.readBigUInt64BE(0x28)) : read32(0x20);
  const shentsize = read16(is64 ? 0x3a : 0x2e);
  const shnum = read16(is64 ? 0x3c : 0x30);

  /** @type {Array<{ nameOffset: number, type: number, size: number }>} */
  const sections = [];
  const maxSections = Math.min(shnum, 512);
  for (let i = 0; i < maxSections; i++) {
    const off = shoff + i * shentsize;
    if (off + shentsize > elf.length) throw new FormatError('ELF section table out of bounds', 'ELF_INVALID');
    sections.push({ nameOffset: read32(off), type: read32(off + 4), size: is64 ? Number(little ? elf.readBigUInt64LE(off + 32) : elf.readBigUInt64BE(off + 32)) : read32(off + 20) });
  }

  if (type !== 3 && type !== 1 && type !== 2) {
    // 3 = ET_DYN (shared object), 1 = ET_REL, 2 = ET_EXEC. Anything else is rejected.
    throw new FormatError(`ELF type ${type} is not loadable as a shared library`, 'ELF_INVALID');
  }

  return {
    elfClass: is64 ? 64 : 32,
    endianness: little ? 'little' : 'big',
    arch: MACHINES[machine] ?? `machine${machine}`,
    machine,
    type,
    sections: sections.slice(0, 32),
    sectionCount: shnum,
    digest: sha256Hex(elf),
  };
}

/**
 * @param {Buffer} elf
 * @param {{ moduleName?: string, appId?: string, abi?: string }} [opts]
 */
export function buildAlib(elf, opts = {}) {
  const info = inspectElf(elf);
  /** @type {Record<string, unknown>} */
  const meta = {
    formatVersion: ALIB_VERSION,
    module: opts.moduleName ?? 'libmodule.alib',
    appId: opts.appId ?? null,
    abi: opts.abi ?? `elf-${info.elfClass}-${info.arch}`,
    arch: info.arch,
    elfClass: info.elfClass,
    endianness: info.endianness,
    sectionCount: info.sectionCount,
    sourceDigest: `sha256:${info.digest}`,
    createdAt: new Date().toISOString(),
    runtimeModule: 'native',
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const w = new ByteWriter();
  w.bytes(Buffer.from(ALIB_MAGIC, 'latin1'));
  w.u16(ALIB_VERSION);
  w.u32(metaBuf.length);
  w.bytes(metaBuf);
  w.bytes(elf);
  const buffer = w.finish();
  return { buffer, info: { ...meta, containerDigest: `sha256:${sha256Hex(buffer)}`, bytes: buffer.length } };
}

/**
 * @param {Buffer} buf
 * @param {{ verifyDigest?: boolean }} [opts]
 */
export function readAlib(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new FormatError('.alib container too small', 'ALIB_INVALID');
  if (buf.subarray(0, 8).toString('latin1') !== ALIB_MAGIC) throw new FormatError('.alib container has invalid magic', 'ALIB_INVALID');
  const r = new ByteReader(buf);
  r.seek(8);
  const version = r.u16();
  if (version !== ALIB_VERSION) throw new FormatError(`Unsupported .alib format version ${version}`, 'ALIB_UNSUPPORTED');
  const metaLen = r.u32();
  const meta = JSON.parse(r.bytes(metaLen).toString('utf8'));
  const elf = Buffer.from(buf.subarray(r.pos));
  const info = inspectElf(elf);
  if (opts.verifyDigest !== false && meta.sourceDigest && meta.sourceDigest !== `sha256:${info.digest}`) {
    throw new FormatError('.alib payload digest does not match its metadata', 'ALIB_INTEGRITY');
  }
  return { version, meta, elf, info };
}
