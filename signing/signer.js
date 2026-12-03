/**
 * signing/signer.js — package signing primitives.
 *
 * The signature covers a canonical byte string (the package "signing input"):
 * the format version, the header JSON, the entry table and every payload byte.
 * Because the signing input is derived from the container rather than from the
 * file sha256, an attacker cannot swap the header and keep a valid signature.
 */
import crypto from 'node:crypto';

/**
 * @param {Buffer} signingInput
 * @param {crypto.KeyObject} privateKey
 * @returns {string} base64 signature
 */
export function signBytes(signingInput, privateKey) {
  const signature = crypto.sign(null, signingInput, privateKey);
  return signature.toString('base64');
}

/**
 * @param {Buffer} signingInput
 * @param {string} signatureBase64
 * @param {crypto.KeyObject} publicKey
 */
export function verifyBytes(signingInput, signatureBase64, publicKey) {
  try {
    return crypto.verify(null, signingInput, publicKey, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

/**
 * Public key fingerprint used in package headers.
 * @param {crypto.KeyObject} publicKey
 */
export function publicKeyFingerprint(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}
