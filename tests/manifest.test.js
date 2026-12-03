/**
 * tests/manifest.test.js — manifest parsing, validation and generation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { findManifest, parseManifest, loadManifest, generateManifest, manifestToAml, amlToManifestObject } from '../manifest/index.js';
import { normalizeManifest } from '../manifest/schema.js';
import { validateManifest, assertValidManifest } from '../manifest/validator.js';
import { parseAml } from '../formats/aml.js';

/** @param {Record<string, string>} files */
function map(files) {
  return new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
}

const validJson = JSON.stringify({
  name: 'Demo',
  id: 'com.example.demo',
  version: '1.0.0',
  entry: 'src/main.js',
  runtime: { version: '1.0.0' },
  capabilities: ['storage.read'],
  permissions: { capabilities: ['storage.read'] },
  build: { targets: ['web'] },
  deployment: { access: 'private' },
});

test('finds a JSON manifest and normalises it', () => {
  const found = findManifest(map({ 'apex.manifest.json': validJson }));
  assert.equal(found.path, 'apex.manifest.json');
  assert.equal(found.source, 'json');
  const parsed = parseManifest(found.raw, 'json', found.path);
  assert.equal(parsed.manifest.id, 'com.example.demo');
  assert.equal(parsed.validation.valid, true);
});

test('finds a nested AML manifest and converts it to the canonical object', () => {
  const aml = `@aml version=1
<manifest name="AML App" id="com.example.aml" version="2.0.0" entry="main.ajs">
  <runtime version="1.0.0" engine="apex-runtime"/>
  <capabilities>
    <capability name="network.fetch"/>
  </capabilities>
  <build minify="true">
    <target name="web"/>
  </build>
  <deployment provider="apex-cloud" access="public"/>
</manifest>`;
  const found = findManifest(map({ 'app/apex.manifest.aml': aml }));
  assert.equal(found.source, 'aml');
  const parsed = parseManifest(found.raw, 'aml', found.path);
  assert.equal(parsed.manifest.name, 'AML App');
  assert.deepEqual(parsed.manifest.capabilities, ['network.fetch']);
  assert.deepEqual(parsed.manifest.build.targets, ['web']);
  assert.equal(parsed.manifest.deployment.access, 'public');
  assert.equal(parsed.validation.valid, true);

  const ast = parseAml(aml);
  const loose = amlToManifestObject(ast);
  assert.equal(loose.id, 'com.example.aml');
});

test('manifest → AML → manifest roundtrip preserves the contract', () => {
  const original = normalizeManifest(JSON.parse(validJson));
  original.capabilities = ['storage.read', 'network.fetch'];
  original.permissions.capabilities = ['storage.read', 'network.fetch'];
  original.dependencies = [{ id: 'apex.ui', version: '^1.0.0' }];
  original.resources = [{ path: 'assets/logo.svg', type: 'image' }];
  original.build.targets = ['web', 'apex'];

  const aml = manifestToAml(original);
  const readBack = parseManifest(aml, 'aml', 'manifest.AML').manifest;
  assert.deepEqual(readBack.capabilities.sort(), original.capabilities.sort());
  assert.deepEqual(readBack.build.targets, original.build.targets);
  assert.deepEqual(readBack.dependencies, original.dependencies);
  assert.deepEqual(readBack.resources, original.resources);
  assert.equal(readBack.deployment.access, 'private');
  assert.equal(readBack.security.signing, true);
});

test('validation rejects invalid manifests with precise issues', () => {
  const result = validateManifest(
    normalizeManifest({
      name: 'x'.repeat(81),
      id: 'Not An Id',
      version: 'v1',
      entry: '../escape.js',
      runtime: { version: 'abc' },
      capabilities: ['teleportation'],
      deployment: { access: 'everyone' },
    })
  );
  assert.equal(result.valid, false);
  const paths = result.errors.map((e) => e.path);
  for (const expected of ['name', 'id', 'version', 'entry', 'runtime.version', 'capabilities', 'deployment.access']) {
    assert.ok(paths.includes(expected), `expected an error for ${expected}, got ${paths.join(', ')}`);
  }
});

test('security settings are never silently ignored', () => {
  const exposeSources = validateManifest(normalizeManifest({ ...JSON.parse(validJson), security: { exposeSources: true } }));
  assert.equal(exposeSources.valid, false);
  assert.ok(exposeSources.errors.some((e) => e.code === 'UNSAFE_SECURITY_SETTING'));

  const unsigned = validateManifest(normalizeManifest({ ...JSON.parse(validJson), security: { signing: false } }));
  assert.equal(unsigned.valid, true);
  assert.ok(unsigned.warnings.some((w) => w.code === 'UNSIGNED_PACKAGE'));
});

test('capabilities must be known and permissions must be declared', () => {
  const result = validateManifest(
    normalizeManifest({
      ...JSON.parse(validJson),
      capabilities: [],
      permissions: { capabilities: ['storage.write'] },
    })
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.code === 'PERMISSION_NOT_DECLARED'));
});

test('missing manifest generates one and reports every generated field', () => {
  const result = loadManifest(map({ 'src/main.js': 'module.exports={};' }), {
    fallbackInfo: { name: 'Detected App', language: 'javascript', entry: 'src/main.js', targets: ['web'] },
  });
  assert.equal(result.source, 'generated');
  assert.equal(result.manifest.id, 'com.apexend.detected-app');
  assert.equal(result.manifest.entry, 'src/main.js');
  assert.ok(result.generatedFields.includes('id'));
  assert.equal(result.validation.valid, true);
});

test('generateManifest picks language specific defaults', () => {
  const android = generateManifest({ name: 'Native App', language: 'android' });
  assert.deepEqual(android.manifest.build.targets, ['android', 'apex']);
  assert.equal(android.manifest.entry, 'classes.dev');

  const ts = generateManifest({ name: 'TS App', language: 'typescript' });
  assert.equal(ts.manifest.entry, 'src/main.ts');
});

test('assertValidManifest throws a structured error', () => {
  assert.throws(
    () => assertValidManifest(normalizeManifest({ name: 'x' })),
    (err) => err.code === 'MANIFEST_INVALID' && Array.isArray(err.issues)
  );
});

test('malformed JSON manifests produce a clear error', () => {
  const found = findManifest(map({ 'apex.manifest.json': '{ not json' }));
  assert.throws(() => parseManifest(found.raw, 'json', found.path), /not valid JSON/);
});
