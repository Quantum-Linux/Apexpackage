/**
 * packager/apex-reader.js — parses and validates ".apex" packages.
 *
 * Used by the packager (verification), the API (inspection/download), the APEX
 * Runtime adapter (loading), and the test suite. Reading verifies:
 *   - container framing (magic, version, trailer),
 *   - TOC bounds (no entry may point outside the payload),
 *   - per-entry SHA-256 digests and the integrity root,
 *   - the signature, when a trust store is supplied.
 */
import { ByteReader, sha256Hex, timingSafeEqual } from '../formats/binary.js';
import { PackageError } from '../formats/errors.js';
import { APEX_MAGIC, APEX_FOOTER_MAGIC, APEX_FORMAT_VERSION, makeSigningInput } from './apex-writer.js';
import { verifyPackageSignature } from '../signing/verifier.js';
import crypto from 'node:crypto';

/**
 * @typedef {object} ApexPackage
 * @property {Record<string, any>} header
 * @property {Array<{ path: string, kind: string, offset: number, size: number, sha256: string, meta?: Record<string, unknown>, data: Buffer }>} entries
 * @property {string} manifestAml
 * @property {Record<string, any>} integrity
 * @property {Buffer} signingInput
 * @property {string|null} signature
 * @property {Buffer} raw
 */

/**
 * @param {Buffer} buffer
 * @param {{ verifySignatures?: boolean, trustedKeys?: Record<string,string>, publicKeyPem?: string|null }} [opts]
 * @returns {ApexPackage & { verification: { integrity: boolean, signature: ReturnType<typeof verifyPackageSignature> } }}
 */
export function readApexPackage(buffer, opts = {}) {
  if (!Buffer.isBuffer(buffer)) throw new PackageError('Package payload must be a Buffer', 'PACKAGE_INVALID_INPUT');
  if (buffer.length < 8 + 2 + 2 + 4 + 4 + 4 + 12 + 8) throw new PackageError('Package is truncated', 'PACKAGE_TRUNCATED');

  const magic = buffer.subarray(0, 8).toString('latin1');
  if (magic !== APEX_MAGIC) throw new PackageError('Not an APEX package (invalid magic)', 'PACKAGE_BAD_MAGIC');

  const footerMagic = buffer.subarray(buffer.length - 8).toString('latin1');
  if (footerMagic !== APEX_FOOTER_MAGIC) throw new PackageError('Package trailer missing (truncated or not a .apex file)', 'PACKAGE_BAD_TRAILER');

  const r = new ByteReader(buffer);
  r.seek(8);
  const formatVersion = r.u16();
  if (formatVersion !== APEX_FORMAT_VERSION) {
    throw new PackageError(`Unsupported .apex format version ${formatVersion} (this reader implements v${APEX_FORMAT_VERSION})`, 'PACKAGE_UNSUPPORTED_VERSION');
  }
  const flags = r.u16();
  const headerLen = r.u32();
  if (headerLen > 8 * 1024 * 1024) throw new PackageError('Package header is unreasonably large', 'PACKAGE_BAD_HEADER');
  const header = JSON.parse(r.bytes(headerLen).toString('utf8'));
  const payloadOffset = r.u32();
  const tocLen = r.u32();
  if (tocLen > 32 * 1024 * 1024) throw new PackageError('Package entry table is unreasonably large', 'PACKAGE_BAD_TOC');
  const toc = JSON.parse(r.bytes(tocLen).toString('utf8'));
  const manifestLen = r.u32();
  if (manifestLen > 8 * 1024 * 1024) throw new PackageError('Package manifest is unreasonably large', 'PACKAGE_BAD_MANIFEST');
  const manifestAml = r.bytes(manifestLen).toString('utf8');
  const payloadStart = r.pos;
  if (payloadOffset !== payloadStart) {
    throw new PackageError(`Package payload offset mismatch: header declares ${payloadOffset}, layout gives ${payloadStart}`, 'PACKAGE_BAD_LAYOUT');
  }
  const payloadLength = toc.payloadLength ?? 0;
  if (payloadStart + payloadLength > buffer.length) throw new PackageError('Package payload extends past end of file', 'PACKAGE_TRUNCATED');
  const payloadEnd = payloadStart + payloadLength;

  /** @type {Array<any>} */
  const entries = [];
  let computedPayload = 0;
  for (const entry of toc.entries ?? []) {
    if (typeof entry.path !== 'string' || !entry.path) throw new PackageError('Package entry is missing a path', 'PACKAGE_BAD_TOC');
    if (entry.path.includes('..') || entry.path.startsWith('/')) throw new PackageError(`Unsafe package entry path "${entry.path}"`, 'PACKAGE_UNSAFE_PATH');
    if (!Number.isInteger(entry.offset) || entry.offset < 0 || entry.offset + entry.size > payloadLength) {
      throw new PackageError(`Package entry "${entry.path}" points outside the payload`, 'PACKAGE_BAD_TOC');
    }
    // Entry offsets are relative to the payload base.
    const absolute = payloadStart + entry.offset;
    const data = Buffer.from(buffer.subarray(absolute, absolute + entry.size));
    computedPayload += data.length;
    entries.push({ ...entry, data });
  }
  if (computedPayload !== payloadLength) {
    throw new PackageError(`Payload length mismatch: TOC declares ${payloadLength}, entries total ${computedPayload}`, 'PACKAGE_BAD_TOC');
  }
  if (payloadEnd + 4 > buffer.length) throw new PackageError('Package integrity block is truncated', 'PACKAGE_TRUNCATED');

  const integrityLen = buffer.readUInt32LE(payloadEnd);
  const integrityStart = payloadEnd + 4;
  if (integrityStart + integrityLen > buffer.length) throw new PackageError('Package integrity block is truncated', 'PACKAGE_TRUNCATED');
  const integrity = JSON.parse(buffer.subarray(integrityStart, integrityStart + integrityLen).toString('utf8'));

  const trailerOffset = buffer.length - 8 - 12;
  const sigLength = buffer.readUInt32LE(trailerOffset);
  const sigOffset = Number(buffer.readBigUInt64LE(trailerOffset + 4));
  if (sigOffset !== integrityStart + integrityLen) {
    throw new PackageError('Signature offset does not match the package layout', 'PACKAGE_BAD_LAYOUT');
  }
  if (sigOffset + sigLength !== trailerOffset) {
    throw new PackageError('Signature block does not align with the trailer', 'PACKAGE_BAD_LAYOUT');
  }
  const signature = sigLength ? buffer.subarray(sigOffset, sigOffset + sigLength) : null;
  const signingInput = makeSigningInput(buffer.subarray(0, sigOffset), sigOffset);

  // Integrity verification.
  let integrityOk = true;
  for (const entry of entries) {
    if (sha256Hex(entry.data) !== entry.sha256) {
      integrityOk = false;
      throw new PackageError(`Integrity check failed for "${entry.path}"`, 'PACKAGE_INTEGRITY');
    }
  }
  const expectedRoot = sha256Hex(
    entries
      .map((e) => `${e.path}\0${e.sha256}`)
      .sort()
      .join('\n')
  );
  if (integrity.entryRoot && integrity.entryRoot !== expectedRoot) {
    throw new PackageError('Package integrity root does not match its entries', 'PACKAGE_INTEGRITY');
  }
  if (integrity.payloadDigest) {
    const digest = crypto.createHash('sha256').update(Buffer.concat(entries.map((e) => e.data))).digest('hex');
    if (!timingSafeEqual(Buffer.from(digest), Buffer.from(integrity.payloadDigest))) {
      throw new PackageError('Package payload digest does not match', 'PACKAGE_INTEGRITY');
    }
  }

  /** @type {ReturnType<typeof verifyPackageSignature>} */
  let signatureResult = { valid: false, trusted: false, keyId: null, reason: 'PACKAGE_UNSIGNED' };
  if (signature) {
    signatureResult = verifyPackageSignature(
      { header, signingInput },
      {
        signature: signature.toString('base64'),
        trustedKeys: opts.trustedKeys,
        publicKeyPem: opts.publicKeyPem ?? header.signature?.publicKey ?? null,
      }
    );
  }

  return {
    header,
    entries,
    manifestAml,
    integrity,
    signingInput,
    signature: signature ? signature.toString('base64') : null,
    raw: buffer,
    flags,
    verification: { integrity: integrityOk, signature: signatureResult },
  };
}

/**
 * Extract a package into a directory map (path → Buffer), refusing unsafe
 * paths. Extraction is in-memory: callers decide where (and whether) to write.
 * @param {ApexPackage} pkg
 * @returns {Map<string, Buffer>}
 */
export function extractPackageEntries(pkg) {
  /** @type {Map<string, Buffer>} */
  const out = new Map();
  for (const entry of pkg.entries) {
    if (entry.path.includes('..') || entry.path.startsWith('/') || entry.path.includes('\0')) {
      throw new PackageError(`Refusing to extract unsafe entry "${entry.path}"`, 'PACKAGE_UNSAFE_PATH');
    }
    out.set(entry.path, entry.data);
  }
  return out;
}

/**
 * Quick structural summary without loading payload data anywhere.
 * @param {Buffer} buffer
 */
export function inspectPackage(buffer) {
  const pkg = readApexPackage(buffer, { verifySignatures: false });
  return {
    packageId: pkg.header.packageId,
    appId: pkg.header.appId,
    appName: pkg.header.appName,
    version: pkg.header.appVersion,
    runtimeVersion: pkg.header.runtimeVersion,
    entry: pkg.header.entry,
    createdAt: pkg.header.createdAt,
    target: pkg.header.target,
    signed: Boolean(pkg.signature),
    signature: pkg.verification.signature,
    integrity: pkg.integrity,
    bytes: buffer.length,
    entries: pkg.entries.map((e) => ({ path: e.path, kind: e.kind, size: e.size, sha256: e.sha256 })),
  };
}
