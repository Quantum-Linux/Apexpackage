/**
 * signing/keys.js — Ed25519 signing key management.
 *
 * Keys are generated locally with Node's crypto module (no external tooling),
 * stored as PKCS8 PEM in config/keys/ (gitignored), and identified by a short
 * key id derived from the public key so packages are self-describing while the
 * private key never leaves the build host.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** @param {Buffer} buf */
export function keyIdFromPublicKey(buf) {
  return `apex-${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)}`;
}

/**
 * Load a signing key from an explicit PEM or from the key directory.
 * @param {{ privateKeyPem?: string|null, keysDir?: string, keyId?: string }} opts
 * @returns {{ privateKey: crypto.KeyObject, publicKey: crypto.KeyObject, keyId: string, publicKeyPem: string, source: string }}
 */
export function loadSigningKey(opts = {}) {
  if (opts.privateKeyPem) {
    const privateKey = crypto.createPrivateKey({ key: normalizePem(opts.privateKeyPem), format: 'pem' });
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error(`APEX_SIGNING_KEY must be an Ed25519 private key (got ${privateKey.asymmetricKeyType})`);
    }
    const publicKey = crypto.createPublicKey(privateKey);
    return {
      privateKey,
      publicKey,
      keyId: opts.keyId ?? keyIdFromPublicKey(publicKey.export({ type: 'spki', format: 'der' })),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      source: 'env',
    };
  }

  const keysDir = opts.keysDir ?? path.resolve('config/keys');
  const privPath = path.join(keysDir, 'signing-key.pem');
  if (!fs.existsSync(privPath)) {
    const err = new Error(
      `No APEX signing key found. Run "apex-package keys generate" to create ${privPath}, or set APEX_SIGNING_KEY.`
    );
    // @ts-expect-error custom field
    err.code = 'SIGNING_KEY_MISSING';
    throw err;
  }
  const privateKey = crypto.createPrivateKey({ key: fs.readFileSync(privPath, 'utf8'), format: 'pem' });
  const publicKey = crypto.createPublicKey(privateKey);
  const derivedId = keyIdFromPublicKey(publicKey.export({ type: 'spki', format: 'der' }));
  return {
    privateKey,
    publicKey,
    keyId: opts.keyId && opts.keyId !== 'apex-package-dev' ? opts.keyId : derivedId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    source: privPath,
  };
}

/**
 * Generate a new key pair on disk.
 * @param {string} keysDir
 * @param {{ overwrite?: boolean, keyId?: string }} [opts]
 */
export function generateSigningKey(keysDir, opts = {}) {
  fs.mkdirSync(keysDir, { recursive: true });
  const privPath = path.join(keysDir, 'signing-key.pem');
  const pubPath = path.join(keysDir, 'signing-key.pub.pem');
  if (fs.existsSync(privPath) && !opts.overwrite) {
    const err = new Error(`Signing key already exists at ${privPath}. Pass --force to replace it.`);
    // @ts-expect-error custom field
    err.code = 'SIGNING_KEY_EXISTS';
    throw err;
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  fs.writeFileSync(privPath, privatePem, { mode: 0o600 });
  fs.writeFileSync(pubPath, publicPem, { mode: 0o644 });
  const keyId = opts.keyId ?? keyIdFromPublicKey(publicKey.export({ type: 'spki', format: 'der' }));
  const meta = {
    keyId,
    algorithm: 'ed25519',
    createdAt: new Date().toISOString(),
    publicKeyPath: 'signing-key.pub.pem',
  };
  fs.writeFileSync(path.join(keysDir, 'signing-key.json'), JSON.stringify(meta, null, 2));
  return { keyId, privateKeyPath: privPath, publicKeyPath: pubPath, publicKeyPem: publicPem };
}

/**
 * Resolve a trusted public key by id for verification.
 * @param {string} keyId
 * @param {{ keysDir?: string, trustedKeys?: Record<string, string> }} [opts]
 * @returns {{ keyId: string, publicKey: crypto.KeyObject, publicKeyPem: string }|null}
 */
export function resolveTrustedKey(keyId, opts = {}) {
  const trusted = opts.trustedKeys ?? {};
  if (trusted[keyId]) {
    return { keyId, publicKey: crypto.createPublicKey({ key: normalizePem(trusted[keyId]), format: 'pem' }), publicKeyPem: trusted[keyId] };
  }
  const keysDir = opts.keysDir ?? path.resolve('config/keys');
  const pubPath = path.join(keysDir, 'signing-key.pub.pem');
  const metaPath = path.join(keysDir, 'signing-key.json');
  if (!fs.existsSync(pubPath)) return null;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta.keyId && meta.keyId !== keyId && !opts.trustedKeys) return null;
    } catch {
      /* fall through: treat as trusted local key */
    }
  }
  const pem = fs.readFileSync(pubPath, 'utf8');
  return { keyId, publicKey: crypto.createPublicKey({ key: pem, format: 'pem' }), publicKeyPem: pem };
}

/**
 * Build a trust store map (keyId → public PEM) from a keys directory.
 * Used by the CLI, the demo and the runtime when verifying local packages.
 * @param {string} keysDir
 * @returns {Record<string, string>}
 */
export function trustedKeysFromDir(keysDir) {
  /** @type {Record<string, string>} */
  const keys = {};
  if (!fs.existsSync(keysDir)) return keys;
  const pubPath = path.join(keysDir, 'signing-key.pub.pem');
  if (!fs.existsSync(pubPath)) return keys;
  const pem = fs.readFileSync(pubPath, 'utf8');
  let keyId = 'apex-package-dev';
  const metaPath = path.join(keysDir, 'signing-key.json');
  if (fs.existsSync(metaPath)) {
    try {
      keyId = JSON.parse(fs.readFileSync(metaPath, 'utf8')).keyId ?? keyId;
    } catch {
      /* keep default id */
    }
  }
  keys[keyId] = pem;
  // Also register the fingerprint-derived id: packages signed with an explicit
  // APEX_SIGNING_KEY_ID carry that id, and both must resolve to the same key.
  try {
    const derived = keyIdFromPublicKey(crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }));
    keys[derived] = pem;
  } catch {
    /* ignore malformed key material */
  }
  return keys;
}

/** @param {string} pem */
function normalizePem(pem) {
  return pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem;
}
