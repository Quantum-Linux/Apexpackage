/**
 * packager/apex-writer.js — builds ".apex" application packages.
 *
 * The container is a purpose-built binary format (not a ZIP with a new name):
 *
 *   [0]  magic            "APEXPKG\0"                        8 bytes
 *   [8]  formatVersion    u16
 *   [10] flags            u16        bit0 signed, bit1 obfuscated
 *   [12] headerLength     u32 + header JSON (UTF-8)
 *        payloadOffset    u32  absolute offset where the payload starts
 *        tocLength        u32 + entry table JSON (entry offsets are relative
 *                             to payloadOffset, so the table size never depends
 *                             on its own serialised length)
 *        manifestLength   u32 + manifest in AML (UTF-8)
 *        payload          concatenated entry bytes
 *        integrityLength  u32 + integrity JSON
 *        signature        sigLen bytes (raw Ed25519, 64 bytes when signed)
 *        trailer          u32 sigLength | u64 sigOffset | "APEXEND\0"
 *
 * The signature covers every byte before the signature block *and* the trailer
 * fields, so neither the header/manifest nor the trailer can be altered while
 * keeping a valid signature.
 */
import { createHash } from 'node:crypto';
import { ByteReader, ByteWriter, sha256Hex } from '../formats/binary.js';
import { PackageError } from '../formats/errors.js';
import { signBytes } from '../signing/signer.js';

export const APEX_MAGIC = 'APEXPKG\0';
export const APEX_FOOTER_MAGIC = 'APEXEND\0';
export const APEX_FORMAT_VERSION = 1;

export const RESERVED_PATHS = new Set(['manifest.AML', 'META/integrity.ajson', 'META/header.ajson']);

/**
 * @typedef {object} ApexEntryInput
 * @property {string} path packaged path (e.g. src/main.ajs)
 * @property {Buffer} data
 * @property {string} [kind] module|resource|config|markup|dex|wasm|native
 * @property {Record<string, unknown>} [meta]
 */

/**
 * @param {{
 *   appId: string,
 *   appName: string,
 *   appVersion: string,
 *   runtimeVersion: string,
 *   entry: string,
 *   target?: string,
 *   buildId: string,
 *   projectId?: string,
 *   packageId?: string,
 *   createdAt?: string,
 *   manifestAml: string,
 *   entries: ApexEntryInput[],
 *   signingKey: { privateKey: import('node:crypto').KeyObject, keyId: string, publicKeyPem: string } | null,
 *   obfuscated?: boolean,
 *   buildInfo?: Record<string, unknown>,
 *   capabilities?: string[],
 *   permissions?: Record<string, unknown>,
 * }} input
 */
export function buildApexPackage(input) {
  if (!input.appId) throw new PackageError('appId is required to build a package', 'PACKAGE_MISSING_APP_ID');
  if (!input.entry) throw new PackageError('entry point is required to build a package', 'PACKAGE_MISSING_ENTRY');
  if (!Array.isArray(input.entries) || input.entries.length === 0) {
    throw new PackageError('Package requires at least one module or resource', 'PACKAGE_EMPTY');
  }

  const packageId = input.packageId ?? newPackageId(input.appId, input.appVersion);
  const createdAt = input.createdAt ?? new Date().toISOString();

  // Deterministic, duplicate-free entry ordering.
  const seen = new Set();
  const entries = [...input.entries]
    .map((e) => ({ ...e, data: Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  for (const entry of entries) {
    if (RESERVED_PATHS.has(entry.path)) throw new PackageError(`Entry path "${entry.path}" is reserved`, 'PACKAGE_RESERVED_PATH');
    if (entry.path.includes('..') || entry.path.startsWith('/')) throw new PackageError(`Unsafe entry path "${entry.path}"`, 'PACKAGE_UNSAFE_PATH');
    if (seen.has(entry.path)) throw new PackageError(`Duplicate package entry "${entry.path}"`, 'PACKAGE_DUPLICATE_ENTRY');
    seen.add(entry.path);
  }
  if (!seen.has(input.entry)) {
    throw new PackageError(`Entry point "${input.entry}" is not part of the package contents`, 'PACKAGE_ENTRY_MISSING');
  }

  const flags = (input.signingKey ? 1 : 0) | (input.obfuscated ? 2 : 0);
  /** @type {Record<string, any>} */
  const header = {
    formatVersion: APEX_FORMAT_VERSION,
    packageId,
    appId: input.appId,
    appName: input.appName,
    appVersion: input.appVersion,
    runtimeVersion: input.runtimeVersion,
    entry: input.entry,
    target: input.target ?? 'apex',
    buildId: input.buildId,
    projectId: input.projectId ?? null,
    createdAt,
    flags: { signed: Boolean(input.signingKey), obfuscated: Boolean(input.obfuscated) },
    capabilities: input.capabilities ?? [],
    permissions: input.permissions ?? {},
    build: input.buildInfo ?? {},
    signature: input.signingKey
      ? { alg: 'ed25519', keyId: input.signingKey.keyId, publicKey: input.signingKey.publicKeyPem }
      : null,
  };

  // --- TOC (relative offsets) + payload ------------------------------------
  /** @type {Array<{ path: string, kind: string, offset: number, size: number, sha256: string, meta?: Record<string, unknown> }>} */
  const toc = [];
  let relative = 0;
  for (const entry of entries) {
    toc.push({
      path: entry.path,
      kind: entry.kind ?? 'resource',
      offset: relative,
      size: entry.data.length,
      sha256: sha256Hex(entry.data),
      ...(entry.meta ? { meta: entry.meta } : {}),
    });
    relative += entry.data.length;
  }
  const payload = Buffer.concat(entries.map((e) => e.data));
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const tocBuf = Buffer.from(JSON.stringify({ payloadLength: payload.length, count: toc.length, offsetBase: 'payload', entries: toc }), 'utf8');
  const manifestBuf = Buffer.from(input.manifestAml, 'utf8');

  // payloadOffset = magic(8) + version(2) + flags(2) + headerLen(4) + header
  //               + payloadOffset(4) + tocLen(4) + toc + manifestLen(4) + manifest
  const payloadOffset = 8 + 2 + 2 + 4 + headerBuf.length + 4 + 4 + tocBuf.length + 4 + manifestBuf.length;

  const integrity = {
    algorithm: 'sha256',
    payloadLength: payload.length,
    payloadOffset,
    entryCount: toc.length,
    entryRoot: sha256Hex(
      toc
        .map((t) => `${t.path}\0${t.sha256}`)
        .sort()
        .join('\n')
    ),
    payloadDigest: sha256Hex(payload),
    generatedAt: createdAt,
  };
  const integrityBuf = Buffer.from(JSON.stringify(integrity), 'utf8');

  const prefixWriter = new ByteWriter();
  prefixWriter.bytes(Buffer.from(APEX_MAGIC, 'latin1'));
  prefixWriter.u16(APEX_FORMAT_VERSION);
  prefixWriter.u16(flags);
  prefixWriter.u32(headerBuf.length).bytes(headerBuf);
  prefixWriter.u32(payloadOffset);
  prefixWriter.u32(tocBuf.length).bytes(tocBuf);
  prefixWriter.u32(manifestBuf.length).bytes(manifestBuf);
  if (prefixWriter.length !== payloadOffset) {
    throw new PackageError(`Internal error: payload offset mismatch (${prefixWriter.length} !== ${payloadOffset})`, 'PACKAGE_INTERNAL');
  }
  prefixWriter.bytes(payload);
  prefixWriter.u32(integrityBuf.length).bytes(integrityBuf);

  const prefix = prefixWriter.finish();
  const sigOffset = prefix.length;

  let signature = Buffer.alloc(0);
  if (input.signingKey) {
    const signingInput = makeSigningInput(prefix, sigOffset);
    signature = Buffer.from(signBytes(signingInput, input.signingKey.privateKey), 'base64');
    if (signature.length !== 64) throw new PackageError('Unexpected Ed25519 signature length', 'PACKAGE_SIGN_FAILED');
  }

  const trailer = new ByteWriter();
  trailer.u32(signature.length);
  trailer.u64(sigOffset);
  trailer.bytes(Buffer.from(APEX_FOOTER_MAGIC, 'latin1'));

  const buffer = Buffer.concat([prefix, signature, trailer.finish()]);
  return {
    buffer,
    header,
    toc,
    entries,
    integrity,
    signature: signature.length ? signature.toString('base64') : null,
    packageId,
    fileDigest: sha256Hex(buffer),
  };
}

/**
 * The canonical byte string covered by the signature: every byte before the
 * signature block, followed by the signature offset (which also pins the block
 * position in the trailer).
 * @param {Buffer} prefix bytes before the signature block
 * @param {number} sigOffset
 */
export function makeSigningInput(prefix, sigOffset) {
  const tail = Buffer.allocUnsafe(8);
  tail.writeBigUInt64LE(BigInt(sigOffset), 0);
  return Buffer.concat([prefix, tail]);
}

/** @param {string} appId @param {string} version */
export function newPackageId(appId, version) {
  const slug = appId.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const rand = createHash('sha256').update(`${appId}:${version}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 10);
  return `${slug}-${version.replace(/[^0-9A-Za-z.-]/g, '')}-${rand}`;
}

export { ByteReader };
