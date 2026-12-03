/**
 * tests/manifest-schema.test.js — the published APEX Manifest contract:
 * JSON Schema integrity, drift guard against the code constants, structural
 * validation and generated-manifest coverage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APEX_MANIFEST_SCHEMA, APEX_MANIFEST_SCHEMA_ID, validateManifestShape } from '../manifest/schema-contract.js';
import { validateAgainstSchema } from '../manifest/json-schema.js';
import { CAPABILITIES, TARGETS, ACCESS_LEVELS, normalizeManifest } from '../manifest/schema.js';
import { validateManifest } from '../manifest/validator.js';
import { generateManifest, parseManifest } from '../manifest/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the published schema is a real, loadable JSON Schema document', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'manifest/apex-manifest.schema.json'), 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(APEX_MANIFEST_SCHEMA_ID, parsed.$id);
  assert.deepEqual([...parsed.required].sort(), ['entry', 'id', 'name', 'runtime', 'version']);
  assert.equal(APEX_MANIFEST_SCHEMA.properties.id.pattern, String.raw`^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*)+$`);
});

test('schema enums cannot drift from the code constants', () => {
  const props = APEX_MANIFEST_SCHEMA.properties;
  assert.deepEqual([...props.capabilities.items.enum], [...CAPABILITIES]);
  assert.deepEqual([...props.permissions.properties.capabilities.items.enum], [...CAPABILITIES]);
  assert.deepEqual([...props.build.properties.targets.items.enum], [...TARGETS]);
  assert.deepEqual([...props.deployment.properties.access.enum], [...ACCESS_LEVELS]);
});

test('structural validation reports precise, path-addressed issues', () => {
  const issues = validateManifestShape({
    name: 'x'.repeat(90),
    id: 'Not An Id',
    version: 'v1',
    entry: '/abs.js',
    runtime: { version: 'one' },
    capabilities: ['teleportation'],
    build: { targets: ['ios'], minify: 'yes' },
    deployment: { access: 'everyone' },
  });
  const paths = new Set(issues.map((i) => i.path));
  for (const expected of ['name', 'id', 'version', 'entry', 'runtime.version', 'capabilities[0]', 'build.targets[0]', 'build.minify', 'deployment.access']) {
    assert.ok(paths.has(expected), `expected an issue at ${expected}, got ${[...paths].join(', ')}`);
  }
  assert.ok(issues.every((i) => i.code.startsWith('SCHEMA_')));

  assert.deepEqual(validateAgainstSchema({ ok: true }, { type: 'object', required: ['ok'] }), []);
  assert.equal(validateAgainstSchema(null, { type: 'object' }).length, 1);
});

test('manifest validation runs the schema alongside the semantic checks', () => {
  const result = validateManifest(
    normalizeManifest({
      name: 'Schema Probe',
      id: 'com.example.schema',
      version: '1.0.0',
      entry: 'src/main.js',
      runtime: { version: '1.0.0' },
      build: { targets: ['ios'] },
      deployment: { access: 'everyone' },
    })
  );
  assert.equal(result.valid, false);
  const codes = result.errors.map((e) => e.code);
  // Semantic codes win on their path; the schema covers the rest.
  assert.ok(codes.includes('UNKNOWN_TARGET'));
  assert.ok(codes.includes('INVALID_ACCESS'));
  const paths = result.errors.map((e) => e.path);
  assert.equal(new Set(paths).size, paths.length, 'each path is reported once');
});

test('the sample project manifest satisfies the schema', () => {
  const manifest = normalizeManifest(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/sample-app/apex.manifest.json'), 'utf8')));
  const issues = validateManifestShape(manifest);
  assert.deepEqual(issues, []);
  assert.equal(validateManifest(manifest).valid, true);
});

test('generated manifests are valid for every detected language', () => {
  const cases = [
    ['javascript', 'src/main.js'],
    ['typescript', 'src/main.ts'],
    ['html', 'index.html'],
    ['android', 'classes.dev'],
    ['wasm', 'module.awasm'],
    ['native', 'libmodule.alib'],
  ];
  for (const [language, entry] of cases) {
    const generated = generateManifest({ name: `${language} app`, language, entry });
    const validation = validateManifest(generated.manifest);
    assert.equal(validation.valid, true, `${language}: ${validation.errors.map((e) => `${e.path}:${e.code}`).join(', ')}`);
    assert.deepEqual(validateManifestShape(generated.manifest), [], `${language} manifest must satisfy the published schema`);
  }
});

test('JSON-authored manifests are schema-checked on parse', () => {
  const parsed = parseManifest(
    JSON.stringify({
      name: 'Parse Probe',
      id: 'com.example.parse',
      version: '1.0.0',
      entry: 'main.js',
      runtime: { version: '1.0.0' },
      capabilities: ['network.fetch'],
      permissions: { capabilities: ['storage.write'] },
    }),
    'json',
    'apex.manifest.json'
  );
  assert.equal(parsed.validation.valid, false);
  // permission not declared is a semantic error, not a schema one
  assert.ok(parsed.validation.errors.some((e) => e.code === 'PERMISSION_NOT_DECLARED'));

  const valid = parseManifest(
    JSON.stringify({
      name: 'Parse Probe',
      id: 'com.example.parse',
      version: '1.0.0',
      entry: 'main.js',
      runtime: { version: '1.0.0' },
      capabilities: ['network.fetch'],
      permissions: { capabilities: ['network.fetch'] },
      build: { targets: ['web', 'apex'] },
      deployment: { provider: 'apex-cloud', access: 'public' },
    }),
    'json',
    'apex.manifest.json'
  );
  assert.equal(valid.validation.valid, true, JSON.stringify(valid.validation.errors));
});
