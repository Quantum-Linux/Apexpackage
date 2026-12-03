/**
 * tests/apexjs.test.js — the APEX.js client runtime: container parsing,
 * integrity + signature verification, trust store, compatibility, resource
 * access and execution (including capability denial).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import APEX, { ApexError, parsePackage } from '../sdk/APEX.js';
import { buildLocal } from '../build-engine/local-build.js';
import { makeTestEnv, sampleZip } from './helpers.js';
import { writeZip } from '../formats/zip.js';
import { generateSigningKey } from '../signing/keys.js';

/** @param {import('../tests/helpers.js').ReturnType<typeof makeTestEnv>} env */
async function buildSample(env) {
  const zipPath = path.join(env.dir, 'sample.zip');
  fs.writeFileSync(zipPath, sampleZip());
  const result = await buildLocal({ zipPath, config: env.config, appInfo: {} });
  return { bytes: fs.readFileSync(result.artifactPath), bundle: fs.readFileSync(result.sourceBundlePath) };
}

/** @param {Record<string, string>} files @param {string} name */
function zipFiles(files) {
  return writeZip(Object.entries(files).map(([p, content]) => ({ name: p, data: Buffer.from(content) })));
}

test('APEX.js: loads, verifies and executes a signed package from bytes', async () => {
  const env = makeTestEnv();
  try {
    const { bytes, bundle } = await buildSample(env);
    const app = await APEX.load(bytes, { trustedKeys: env.trustedKeys, sourceBundle: bundle });

    assert.equal(app.info.appId, 'com.apexend.sample');
    assert.equal(app.info.entry, 'src/main.ajs');
    assert.equal(app.verification.integrity, true);
    assert.equal(app.verification.signature.valid, true);
    assert.equal(app.verification.signature.trusted, true);
    assert.equal(app.verification.signature.keyId, env.config.signing.keyId);
    assert.deepEqual(app.capabilities, ['storage.read']);
    assert.deepEqual(app.manifest.deployment.access, 'private');

    const resources = app.listResources();
    assert.ok(resources.includes('resources/styles/main.css'));
    assert.match(app.readResource('resources/styles/main.css'), /body|:root/);
    assert.ok(Array.isArray(app.manifest.capabilities));

    const out = await app.run({ args: { name: 'APEX.js' } });
    assert.equal(out.ok, true, JSON.stringify(out.error));
    assert.match(String(out.result.message), /Hello, APEX\.js!/);
    assert.ok(Array.isArray(out.logs), 'module console output is collected');
    assert.deepEqual(out.capabilities, ['storage.read']);
  } finally {
    env.cleanup();
  }
});

test('APEX.js: loads a package over HTTP with a bearer token', async () => {
  const env = makeTestEnv();
  try {
    const { bytes, bundle } = await buildSample(env);
    /** @type {Record<string,string>} */
    let seenHeaders = {};
    const fetchImpl = async (/** @type {any} */ url, /** @type {any} */ init) => {
      seenHeaders = init.headers;
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/vnd.apx.package' } });
    };
    const app = await APEX.load('https://packages.example.test/runtime/com.apexend.sample/package', {
      token: 'runtime-token',
      trustedKeys: env.trustedKeys,
      fetchImpl: /** @type {any} */ (fetchImpl),
      sourceBundle: bundle,
    });
    assert.equal(seenHeaders.authorization, 'Bearer runtime-token');
    assert.match(String(seenHeaders.accept), /application\/vnd\.apx\.package/);
    assert.equal((await app.run({})).ok, true);

    const failed = /** @type {any} */ (async () => new Response('nope', { status: 404 }));
    await assert.rejects(
      () => APEX.load('https://packages.example.test/missing', { fetchImpl: failed }),
      (err) => err instanceof ApexError && err.code === 'RUNTIME_FETCH_FAILED'
    );
  } finally {
    env.cleanup();
  }
});

test('APEX.js: tampered payload and manifest are rejected before execution', async () => {
  const env = makeTestEnv();
  try {
    const { bytes: original } = await buildSample(env);

    // Payload tampering is caught by the per-entry SHA-256. Locate the module
    // payload by its container header and flip one byte of its code.
    const payloadTampered = Buffer.from(original);
    const moduleStart = payloadTampered.indexOf(Buffer.from('endpoint-stub'));
    assert.ok(moduleStart > 0, 'module payload is present');
    payloadTampered[moduleStart + 40] ^= 0x01;
    await assert.rejects(
      () => APEX.load(payloadTampered, { trustedKeys: env.trustedKeys }),
      (err) => err instanceof ApexError && err.code === 'PACKAGE_INTEGRITY'
    );

    // Manifest/header tampering is not covered by the entry digests; the
    // signature must catch it.
    const amlNeedle = Buffer.from('@aml version=1');
    const index = original.indexOf(amlNeedle);
    assert.ok(index > 0, 'manifest is present in the container');
    const manifestTampered = Buffer.from(original);
    manifestTampered[index + 20] ^= 0x01;
    await assert.rejects(
      () => APEX.load(manifestTampered, { trustedKeys: env.trustedKeys }),
      (err) => err instanceof ApexError && err.code === 'PACKAGE_SIGNATURE_INVALID'
    );

    // A flipped signature byte is rejected too.
    const signatureTampered = Buffer.from(original);
    const parsed = parsePackage(signatureTampered);
    signatureTampered[signatureTampered.length - 20 - 1] ^= 0xff;
    assert.ok(parsed.signature, 'package is signed');
    await assert.rejects(
      () => APEX.load(signatureTampered, { trustedKeys: env.trustedKeys }),
      (err) => err instanceof ApexError && ['PACKAGE_SIGNATURE_INVALID', 'PACKAGE_INTEGRITY'].includes(err.code)
    );
  } finally {
    env.cleanup();
  }
});

test('APEX.js: trust store, unsigned policy and runtime compatibility', async () => {
  const env = makeTestEnv();
  const otherKeys = path.join(env.dir, 'other-keys');
  try {
    const { bytes, bundle } = await buildSample(env);
    generateSigningKey(otherKeys, { overwrite: true });
    const otherPem = fs.readFileSync(path.join(otherKeys, 'signing-key.pub.pem'), 'utf8');

    // Present in the trust store under an id the package was not signed with.
    await assert.rejects(
      () => APEX.load(bytes, { trustedKeys: { 'some-other-key': otherPem } }),
      (err) => err instanceof ApexError && err.code === 'PACKAGE_UNTRUSTED_KEY'
    );

    // Integrity-only mode: verification is reported, the key is not trusted.
    const integrityOnly = await APEX.load(bytes, { trustedKeys: undefined, sourceBundle: bundle });
    assert.equal(integrityOnly.verification.signature.valid, true);
    assert.equal(integrityOnly.verification.signature.trusted, false);

    await assert.rejects(
      () => APEX.load(bytes, { trustedKeys: env.trustedKeys, runtimeVersion: '2.0.0', sourceBundle: bundle }),
      (err) => err instanceof ApexError && err.code === 'RUNTIME_INCOMPATIBLE'
    );
  } finally {
    env.cleanup();
  }
});

test('APEX.js: capabilities are enforced inside the package', async () => {
  const env = makeTestEnv();
  try {
    const zip = zipFiles(
      {
        'apex.manifest.json': JSON.stringify({
          name: 'Capability Probe',
          id: 'com.example.capprobe',
          version: '1.0.0',
          entry: 'main.js',
          runtime: { version: '1.0.0' },
          capabilities: ['storage.read'],
        }),
        'main.js': 'exports.run = function () { return __apex.fetch("https://example.test/"); };',
      },
      'capability-probe.zip'
    );
    const zipPath = path.join(env.dir, 'capability-probe.zip');
    fs.writeFileSync(zipPath, zip);
    const result = await buildLocal({ zipPath, config: env.config, appInfo: {} });
    const app = await APEX.load(fs.readFileSync(result.artifactPath), { trustedKeys: env.trustedKeys, sourceBundle: fs.readFileSync(result.sourceBundlePath) });

    const denied = await app.run({});
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'RUNTIME_CAPABILITY_DENIED');

    // Even when declared, a capability requires a grant from the host.
    const ungranted = await app.run({ grant: ['storage.write'] });
    assert.equal(ungranted.ok, false);
    assert.equal(ungranted.error?.code, 'RUNTIME_CAPABILITY_DENIED');
  } finally {
    env.cleanup();
  }
});

test('APEX.js: verify() reports identity without loading modules', async () => {
  const env = makeTestEnv();
  try {
    const { bytes } = await buildSample(env);
    const summary = await APEX.verify(bytes, { trustedKeys: env.trustedKeys });
    assert.equal(summary.appId, 'com.apexend.sample');
    assert.equal(summary.version, '1.2.0');
    assert.equal(summary.entries, 7);
    assert.equal(summary.integrity, true);
    assert.equal(summary.signature.valid, true);
    assert.equal(summary.signature.trusted, true);
    assert.equal(summary.packageId, parsePackage(bytes).header.packageId);
  } finally {
    env.cleanup();
  }
});

test('APEX.js: rejects non-package input and unsafe structures', async () => {
  await assert.rejects(() => APEX.load(new Uint8Array(4)), (err) => err instanceof ApexError && err.code === 'PACKAGE_TRUNCATED');
  await assert.rejects(
    () => APEX.load(new Uint8Array(64)),
    (err) => err instanceof ApexError && err.code === 'PACKAGE_BAD_MAGIC'
  );
  const env = makeTestEnv();
  try {
    const { bytes } = await buildSample(env);
    // Truncated container.
    await assert.rejects(
      () => APEX.load(bytes.subarray(0, bytes.length - 9), { trustedKeys: env.trustedKeys }),
      (err) => err instanceof ApexError && err.code === 'PACKAGE_BAD_TRAILER'
    );
  } finally {
    env.cleanup();
  }
});
