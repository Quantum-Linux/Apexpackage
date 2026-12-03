/**
 * security/archive-guard.js — archive validation and safe extraction.
 *
 * Defends against: path traversal ("../"), absolute paths, Windows drive paths,
 * symlink/hardlink entries, special files, NUL bytes in names, duplicate
 * entries, oversized archives, too many entries, and compression bombs.
 *
 * Every check returns a structured error with a stable code so the API can
 * report exactly why an upload was rejected.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readZip } from '../formats/zip.js';

export class ArchiveRejectedError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'ArchiveRejectedError';
    this.code = code;
    this.details = details;
  }
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

/**
 * Normalise and validate an entry name.
 * @param {string} name
 * @returns {string} normalised POSIX path
 */
export function normalizeEntryPath(name) {
  if (typeof name !== 'string' || name.length === 0) throw new ArchiveRejectedError('Archive contains an entry with an empty name', 'ARCHIVE_EMPTY_NAME');
  if (name.includes('\0')) throw new ArchiveRejectedError(`Archive entry name contains a NUL byte`, 'ARCHIVE_NUL_BYTE');
  const unified = name.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(unified)) throw new ArchiveRejectedError(`Archive entry uses an absolute Windows path: ${name}`, 'ARCHIVE_ABSOLUTE_PATH');
  if (unified.startsWith('/')) throw new ArchiveRejectedError(`Archive entry uses an absolute path: ${name}`, 'ARCHIVE_ABSOLUTE_PATH');
  const segments = unified.split('/').filter((s, i, arr) => !(s === '' && i === arr.length - 1));
  /** @type {string[]} */
  const clean = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new ArchiveRejectedError(`Archive entry escapes the extraction root: ${name}`, 'ARCHIVE_PATH_TRAVERSAL');
    if (seg.length > 255) throw new ArchiveRejectedError(`Archive entry name segment is too long: ${name.slice(0, 80)}…`, 'ARCHIVE_NAME_TOO_LONG');
    clean.push(seg);
  }
  if (clean.length === 0) throw new ArchiveRejectedError(`Archive entry has no usable path: ${name}`, 'ARCHIVE_EMPTY_NAME');
  const joined = clean.join('/');
  if (joined.length > 1024) throw new ArchiveRejectedError('Archive entry path is too long', 'ARCHIVE_NAME_TOO_LONG');
  return joined;
}

/**
 * Validate a ZIP buffer and return safe, normalised entries.
 * @param {Buffer} buffer
 * @param {{ maxFiles?: number, maxTotalBytes?: number, maxFileBytes?: number, maxCompressionRatio?: number }} [limits]
 * @returns {{ entries: Array<{ path: string, data: Buffer, isDirectory: boolean, mode: number }>, stats: { files: number, bytes: number, totalCompressed: number, directories: number } }}
 */
export function validateArchive(buffer, limits = {}) {
  const maxFiles = limits.maxFiles ?? 20000;
  const maxTotalBytes = limits.maxTotalBytes ?? 200 * 1024 * 1024;
  const maxFileBytes = limits.maxFileBytes ?? 64 * 1024 * 1024;
  const maxRatio = limits.maxCompressionRatio ?? 200;

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ArchiveRejectedError('Uploaded file is empty', 'ARCHIVE_EMPTY');
  }
  // Sniff for a ZIP local-header signature to fail fast with a clear message.
  if (buffer.length >= 4 && buffer.readUInt32LE(0) !== 0x04034b50 && buffer.readUInt32LE(0) !== 0x06054b50) {
    if (buffer.subarray(0, 4).toString('latin1') === 'PK\x03\x04' || true) {
      const eocd = findEocdOffset(buffer);
      if (eocd < 0) throw new ArchiveRejectedError('File is not a valid ZIP archive', 'ARCHIVE_NOT_ZIP');
    }
  }

  let archive;
  try {
    archive = readZip(buffer, { maxEntries: maxFiles, maxEntryBytes: maxFileBytes, maxTotalBytes });
  } catch (err) {
    throw new ArchiveRejectedError(`Invalid ZIP archive: ${(err && err.message) || err}`, 'ARCHIVE_NOT_ZIP');
  }

  if (archive.entries.length === 0) throw new ArchiveRejectedError('ZIP archive contains no files', 'ARCHIVE_EMPTY');
  if (archive.entries.length > maxFiles) {
    throw new ArchiveRejectedError(`ZIP archive contains ${archive.entries.length} entries (limit ${maxFiles})`, 'ARCHIVE_TOO_MANY_FILES');
  }

  /** @type {Map<string, true>} */
  const seen = new Map();
  /** @type {Array<{ path: string, data: Buffer, isDirectory: boolean, mode: number }>} */
  const entries = [];
  let totalBytes = 0;
  let totalCompressed = 0;
  let directories = 0;

  for (const entry of archive.entries) {
    const normalised = normalizeEntryPath(entry.name);
    const mode = (entry.externalAttributes >>> 16) & 0xffff;
    const fileType = mode & S_IFMT;

    if (fileType === S_IFLNK) throw new ArchiveRejectedError(`Archive contains a symbolic link: ${normalised}`, 'ARCHIVE_SYMLINK');
    if (fileType !== 0 && fileType !== S_IFREG && fileType !== S_IFDIR) {
      throw new ArchiveRejectedError(`Archive contains a special file (mode ${mode.toString(8)}): ${normalised}`, 'ARCHIVE_SPECIAL_FILE');
    }
    if (entry.isDirectory) {
      directories++;
      continue;
    }
    if (seen.has(normalised)) {
      throw new ArchiveRejectedError(`Archive contains duplicate entries for "${normalised}" (overwrite attack)`, 'ARCHIVE_DUPLICATE_ENTRY');
    }
    seen.set(normalised, true);
    if (entry.uncompressedSize > maxFileBytes) {
      throw new ArchiveRejectedError(`Entry "${normalised}" is ${entry.uncompressedSize} bytes (limit ${maxFileBytes})`, 'ARCHIVE_ENTRY_TOO_LARGE');
    }
    if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > maxRatio) {
      throw new ArchiveRejectedError(`Entry "${normalised}" has a suspicious compression ratio`, 'ARCHIVE_COMPRESSION_BOMB');
    }
    totalBytes += entry.uncompressedSize;
    totalCompressed += entry.compressedSize;
    if (totalBytes > maxTotalBytes) {
      throw new ArchiveRejectedError(`Archive expands to more than ${maxTotalBytes} bytes`, 'ARCHIVE_TOO_LARGE');
    }
    entries.push({ path: normalised, data: entry.data, isDirectory: false, mode: mode || 0o100644 });
  }

  if (entries.length === 0) throw new ArchiveRejectedError('ZIP archive contains no regular files', 'ARCHIVE_EMPTY');
  return { entries, stats: { files: entries.length, bytes: totalBytes, totalCompressed, directories } };
}

/** @param {Buffer} buf */
function findEocdOffset(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/**
 * Detect the common "wrapped" archive layout (a single top-level directory
 * containing the project) and return the prefix to strip.
 * @param {string[]} paths
 * @returns {string} prefix with a trailing slash, or '' when the project is at the root
 */
export function detectRootPrefix(paths) {
  if (paths.length === 0) return '';
  const firstSegments = new Set(paths.map((p) => p.split('/')[0]));
  if (firstSegments.size !== 1) return '';
  const [only] = [...firstSegments];
  const allNested = paths.every((p) => p.includes('/'));
  return allNested && only !== 'src' ? `${only}/` : '';
}

/**
 * Write validated entries into a target directory.
 * Re-checks containment before each write as defence in depth.
 * @param {Array<{ path: string, data: Buffer }>} entries
 * @param {string} targetDir
 * @param {{ stripPrefix?: string }} [opts]
 */
export function extractEntries(entries, targetDir, opts = {}) {
  const root = path.resolve(targetDir);
  fs.mkdirSync(root, { recursive: true });
  const stripPrefix = opts.stripPrefix ?? '';
  /** @type {string[]} */
  const written = [];

  for (const entry of entries) {
    let rel = entry.path;
    if (stripPrefix && rel.startsWith(stripPrefix)) rel = rel.slice(stripPrefix.length);
    if (!rel) continue;
    // Never trust a previously computed path.
    const safeRel = normalizeEntryPath(rel);
    const dest = path.resolve(root, safeRel);
    if (dest !== root && !dest.startsWith(root + path.sep)) {
      throw new ArchiveRejectedError(`Refusing to write outside the extraction root: ${safeRel}`, 'ARCHIVE_PATH_TRAVERSAL');
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.data, { mode: 0o644 });
    written.push(safeRel);
  }
  return written;
}

/**
 * Read an extracted directory into a Map<relativePath, Buffer>.
 * @param {string} dir
 * @param {{ ignore?: string[] }} [opts]
 */
export function readProjectDirectory(dir, opts = {}) {
  const ignore = new Set(opts.ignore ?? []);
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  const root = path.resolve(dir);

  /** @param {string} current */
  const walk = (current) => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) return; // never follow links out of the project
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(current).sort()) {
        if (ignore.has(child)) continue;
        walk(path.join(current, child));
      }
      return;
    }
    if (!stat.isFile()) return;
    const rel = path.relative(root, current).split(path.sep).join('/');
    if (stat.size > 64 * 1024 * 1024) return;
    files.set(rel, fs.readFileSync(current));
  };
  walk(root);
  return files;
}
