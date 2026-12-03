/**
 * signing/verifier.js — package signature verification entry point.
 * Kept separate from the reader so a runtime can verify a package without
 * depending on packaging code.
 */
import crypto from 'node:crypto';
import { verifyBytes, publicKeyFingerprint } from './signer.js';

/**
 * @param {object} packageFile parsed .apex structure from packager/apex-reader.js
 * @param {{ trustedKeys?: Record<string, string>, publicKeyPem?: string|null, requireTrusted?: boolean, signature?: string|null }} [opts]
 * @returns {{ valid: boolean, trusted: boolean, keyId: string|null, reason?: string, fingerprint?: string }}
 */
export function verifyPackageSignature(pkg, opts = {}) {
  const sig = pkg.header?.signature;
  // The signature value lives in the container's signature block; the header
  // only carries the algorithm, key id and public key.
  const value = opts.signature ?? sig?.value ?? null;
  if (!value) {
    return { valid: false, trusted: false, keyId: sig?.keyId ?? null, reason: 'PACKAGE_UNSIGNED' };
  }
  const pem = opts.publicKeyPem ?? sig.publicKey ?? null;
  if (!pem) return { valid: false, trusted: false, keyId: sig.keyId ?? null, reason: 'PACKAGE_NO_PUBLIC_KEY' };

  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: pem, format: 'pem' });
  } catch {
    return { valid: false, trusted: false, keyId: sig.keyId ?? null, reason: 'PACKAGE_BAD_PUBLIC_KEY' };
  }

  const valid = verifyBytes(pkg.signingInput, String(value), publicKey);
  if (!valid) return { valid: false, trusted: false, keyId: sig.keyId ?? null, reason: 'PACKAGE_SIGNATURE_INVALID' };

  const fingerprint = publicKeyFingerprint(publicKey);
  const trustedKeys = opts.trustedKeys ?? null;
  let trusted = false;
  if (trustedKeys) {
    const trustedPem = sig.keyId ? trustedKeys[sig.keyId] : undefined;
    if (trustedPem) {
      try {
        trusted = publicKeyFingerprint(crypto.createPublicKey({ key: trustedPem, format: 'pem' })) === fingerprint;
      } catch {
        trusted = false;
      }
    }
  }
  if (!trustedKeys && opts.requireTrusted !== true) {
    // Without a trust store we can only assert integrity, not identity.
    trusted = false;
  }
  return { valid, trusted, keyId: sig.keyId ?? null, fingerprint };
}
