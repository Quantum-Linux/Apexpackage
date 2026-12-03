/**
 * tests/pipeline.test.js — compilation, transformation, packaging, signing,
 * extraction and runtime execution (offline, no HTTP).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildLocal } from '../build-engine/local-build.js';
import { makeTestEnv, sampleZip, ROOT } from './helpers.js';
import { readApexPackage, extractPackageEntries, inspectPackage } from '../packager/apex-reader.js';
import { buildApexPackage } from '../packager/apex-writer.js';
import { decodeModule } from '../compiler/module-format.js';
import { loadApexApp, executeApexApp } from '../runtime-adapter/index.js';
import { readAml } from '../runtime-adapter/aml-bridge.js';
import { compileJsModule } from '../compiler/javascript.js';
import { typescriptAvailability } from '../compiler/typescript.js';
import { getCompiler, compilerCapabilities } from '../compiler/registry.js';
import { minifyJs } from '../compiler/js-tokenizer.js';
import { writeZip } from '../formats/zip.js';
import { makeDex } from './fixtures.js';

async function buildSample(env) {
  const zipPath = path.join(env.dir, 'sample.zip');
  fs.writeFileSync(zipPath, sampleZip());
  return buildLocal({ zipPath, config: env.config, appInfo: {} });
}

test('sample project builds into a signed, verified .apx package', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    assert.ok(result.artifactBytes > 1000);
    assert.equal(result.detection.language, 'javascript');
    assert.equal(result.header.appId, 'com.apexend.sample');
    assert.equal(result.header.entry, 'src/main.ajs');
    assert.equal(result.signing?.keyId, result.header.signature.keyId);
    assert.equal(result.entries.length, 7);

    const buffer = fs.readFileSync(result.artifactPath);
    const pkg = readApexPackage(buffer, { trustedKeys: env.trustedKeys });
    assert.equal(pkg.verification.integrity, true);
    assert.equal(pkg.verification.signature.valid, true);
    assert.equal(pkg.verification.signature.trusted, true);

    const paths = pkg.entries.map((e) => e.path).sort();
    assert.deepEqual(paths, [
      'assets/theme.AML',
      'config/app.ajson',
      'package.ajson',
      'resources/assets/logo.svg',
      'resources/styles/main.css',
      'src/lib/greeter.ajs',
      'src/main.ajs',
    ]);

    // Development files must not survive into the package.
    for (const forbidden of ['.env', 'tests/main.test.js', 'README.md', 'apex.manifest.json']) {
      assert.ok(!paths.includes(forbidden), `${forbidden} must be excluded`);
    }
  } finally {
    env.cleanup();
  }
});

test('compiled modules are transformed, not renamed', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const pkg = readApexPackage(fs.readFileSync(result.artifactPath));
    const bundle = JSON.parse(fs.readFileSync(result.sourceBundlePath, 'utf8'));
    const main = decodeModule(Buffer.from(bundle.modules['src/main.ajs'], 'base64'));
    assert.equal(main.lang, 'js');
    assert.deepEqual(main.deps.sort(), ['config/app.ajson', 'src/lib/greeter.ajs']);
    assert.ok(main.code.includes('apex:src/lib/greeter.ajs'), 'require must be linked to the package path');
    assert.ok(!main.code.includes('sourceMappingURL'));
    assert.ok(main.sourceDigest.startsWith('sha256:'));

    const config = JSON.parse(pkg.entries.find((e) => e.path === 'config/app.ajson').data.toString());
    assert.equal(config.$apex, 1);
    assert.equal(config.data.theme.primary, '#58a6ff');
    assert.ok(config.digest.startsWith('sha256:'));
    assert.ok(!('sourceMap' in config.data), 'development keys are stripped');

    const aml = pkg.entries.find((e) => e.path === 'assets/theme.AML').data.toString();
    assert.match(aml, /^@aml version=1/);
    assert.match(aml, /<theme /);

    const css = pkg.entries.find((e) => e.path === 'resources/styles/main.css').data.toString();
    assert.ok(css.length < fs.readFileSync(path.join(ROOT, 'examples/sample-app/styles/main.css')).length);
  } finally {
    env.cleanup();
  }
});

test('tampering with package bytes is detected', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const buffer = fs.readFileSync(result.artifactPath);
    // Flip a payload byte (inside the module text).
    const target = buffer.indexOf(Buffer.from('endpoint-stub'));
    assert.ok(target > 0);
    const tampered = Buffer.from(buffer);
    tampered[target] = 'J'.charCodeAt(0);
    assert.throws(() => readApexPackage(tampered), /Integrity|digest|signature/i);

    // Flip the format version byte: the container must be rejected.
    const headerTamper = Buffer.from(buffer);
    assert.equal(headerTamper[8], 0x01);
    headerTamper[8] = 0x02;
    assert.throws(() => readApexPackage(headerTamper), /version/i);
  } finally {
    env.cleanup();
  }
});

test('APEX Runtime loads the package and executes the app', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const app = await loadApexApp({ buffer: fs.readFileSync(result.artifactPath), trustedKeys: env.trustedKeys, sourceBundle: fs.readFileSync(result.sourceBundlePath) });
    assert.equal(app.verification.integrity, true);
    assert.equal(app.verification.signature.trusted, true);
    assert.equal(app.verification.compatible, true);
    assert.equal(app.manifest.capabilities.includes('storage.read'), true);

    const run = executeApexApp(app, { args: { name: 'Runtime' } });
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.equal(run.result.message, 'Hello, Runtime! Welcome to APEXEND.');
    assert.equal(run.result.theme.primary, '#58a6ff');
    assert.ok(run.result.resources.includes('assets/theme.AML'));
    assert.deepEqual(run.capabilities, ['storage.read']);
  } finally {
    env.cleanup();
  }
});

test('runtime rejects untrusted signing keys and unsigned packages', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const buffer = fs.readFileSync(result.artifactPath);
    await assert.rejects(
      () => loadApexApp({ buffer, trustedKeys: { 'other-key': env.trustedKeys[Object.keys(env.trustedKeys)[0]] } }),
      /not in the runtime trust store/
    );

    const unsigned = buildApexPackage({
      appId: 'com.example.unsigned',
      appName: 'Unsigned',
      appVersion: '1.0.0',
      runtimeVersion: '1.0.0',
      entry: 'main.ajs',
      buildId: 'b1',
      manifestAml: '@aml version=1\n<manifest name="x" id="com.example.unsigned" version="1.0.0" entry="main.ajs"/>\n',
      entries: [
        {
          path: 'main.ajs',
          data: Buffer.from('/*!APEX-JS 1 id=main.ajs lang=js deps=[] enc=plain src=sha256:x */\nmodule.exports={ok:true};'),
          kind: 'module',
        },
      ],
      signingKey: null,
    });
    await assert.rejects(() => loadApexApp({ buffer: unsigned.buffer }), /signature verification failed/);
    const allowed = await loadApexApp({ buffer: unsigned.buffer, allowUnsigned: true });
    assert.equal(allowed.verification.signature.valid, false);
    assert.equal(executeApexApp(allowed).result.ok, true);
  } finally {
    env.cleanup();
  }
});

test('runtime enforces capability grants for network access', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const app = await loadApexApp({ buffer: fs.readFileSync(result.artifactPath), trustedKeys: env.trustedKeys, sourceBundle: fs.readFileSync(result.sourceBundlePath) });
    // Inject a module that attempts a granted capability check.
    app.modules.set(
      'probe.ajs',
      {
        path: 'probe.ajs',
        kind: 'module',
        data: Buffer.from(
          '/*!APEX-JS 1 id=probe.ajs lang=js deps=[] enc=plain src=sha256:x */\n' +
            'module.exports = { run: () => ({ can: __apex.has("network.fetch") }) };'
        ),
      }
    );
    app.entry = 'probe.ajs';
    const denied = executeApexApp(app, { grant: [] });
    assert.equal(denied.ok, true);
    assert.equal(denied.result.can, false);

    const grantedRun = executeApexApp(app, { grant: ['network.fetch'] });
    assert.equal(grantedRun.result.can, false, 'capability must also be declared in the manifest');
  } finally {
    env.cleanup();
  }
});

test('package extraction reproduces the payload', async () => {
  const env = makeTestEnv();
  try {
    const result = await buildSample(env);
    const pkg = readApexPackage(fs.readFileSync(result.artifactPath));
    const entries = extractPackageEntries(pkg);
    assert.equal(entries.size, 7);
    assert.ok(entries.get('src/main.ajs').toString().includes('endpoint-stub'));
    const inspection = inspectPackage(fs.readFileSync(result.artifactPath));
    assert.equal(inspection.signed, true);
    assert.equal(inspection.entries.length, 7);
    assert.equal(readAml(pkg.manifestAml).id, 'com.apexend.sample');
  } finally {
    env.cleanup();
  }
});

test('JavaScript compiler reports unsupported dependencies instead of dropping them', () => {
  const files = new Map([['src/main.js', Buffer.from("const left = require('lodash');")]]);
  assert.throws(
    () =>
      compileJsModule(
        { path: 'src/main.js', source: "const left = require('lodash');" },
        { files, manifest: { id: 'com.example.x' }, detection: {}, log: () => {}, warn: () => {}, options: { minify: true } }
      ),
    (err) => err.code === 'UNSUPPORTED_DEPENDENCY'
  );
});

test('JavaScript compiler refuses unresolvable relative imports', () => {
  const files = new Map([['src/main.js', Buffer.from("require('./missing.js');")]]);
  assert.throws(
    () =>
      compileJsModule(
        { path: 'src/main.js', source: "require('./missing.js');" },
        { files, manifest: { id: 'com.example.x' }, detection: {}, log: () => {}, warn: () => {}, options: { minify: true } }
      ),
    (err) => err.code === 'MODULE_NOT_FOUND'
  );
});

test('minifier keeps ASI-safe line breaks and preserves strings/regex', () => {
  const source = `// comment
const a = "line\\nbreak";
const b = 1
const c = /a\\/b/g
return_value(a / b)`;
  const min = minifyJs(source);
  assert.ok(!min.includes('// comment'));
  assert.ok(min.includes('const b = 1\nconst c = /a\\/b/g'), min);
  assert.ok(min.includes('"line\\nbreak"'));
});

test('TypeScript pipeline compiles to .ats when the compiler is installed', async (t) => {
  const availability = typescriptAvailability();
  if (!availability.available) {
    t.skip(`TypeScript compiler unavailable: ${availability.reason}`);
    return;
  }
  const env = makeTestEnv();
  try {
    const zip = writeZip([
      {
        name: 'tsconfig.json',
        data: JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'commonjs' } }),
      },
      { name: 'src/main.ts', data: 'import { add } from "./math";\nexport function run(): { total: number } {\n  return { total: add(20, 22) };\n}\n' },
      { name: 'src/math.ts', data: 'export function add(a: number, b: number): number {\n  return a + b;\n}\n' },
      { name: 'assets/data.json', data: '{"value":42}' },
    ]);
    const zipPath = path.join(env.dir, 'ts.zip');
    fs.writeFileSync(zipPath, zip);
    const result = await buildLocal({ zipPath, config: env.config, appInfo: { name: 'TS App' } });
    assert.equal(result.detection.language, 'typescript');
    const pkg = readApexPackage(fs.readFileSync(result.artifactPath), { trustedKeys: env.trustedKeys });
    const paths = pkg.entries.map((e) => e.path).sort();
    assert.ok(paths.includes('src/main.ats'));
    assert.ok(paths.includes('src/math.ats'));
    const main = decodeModule(Buffer.from(JSON.parse(fs.readFileSync(result.sourceBundlePath, 'utf8')).modules['src/main.ats'], 'base64'));
    assert.equal(main.lang, 'ts');
    assert.ok(main.code.includes('apex:src/math.ats'));
    assert.ok(!main.code.includes(': number'), 'types must be erased');

    const app = await loadApexApp({ buffer: fs.readFileSync(result.artifactPath), trustedKeys: env.trustedKeys, sourceBundle: fs.readFileSync(result.sourceBundlePath) });
    const run = executeApexApp(app);
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.deepEqual(run.result, { total: 42 });
  } finally {
    env.cleanup();
  }
});

test('Android pipeline packages DEX into .dev and fails clearly without bytecode', async () => {
  const env = makeTestEnv();
  try {
    const withDex = writeZip([
      { name: 'AndroidManifest.xml', data: '<manifest package="com.example"/>' },
      { name: 'app/build/outputs/apk/debug/classes.dex', data: makeDex('Lcom/example/Main;') },
      { name: 'app/src/main/res/values/strings.xml', data: '<resources><string name="app">Demo</string></resources>' },
    ]);
    const zipPath = path.join(env.dir, 'android.zip');
    fs.writeFileSync(zipPath, withDex);
    const result = await buildLocal({ zipPath, config: env.config, appInfo: { name: 'Android app' } });
    assert.equal(result.detection.language, 'android');
    const pkg = readApexPackage(fs.readFileSync(result.artifactPath), { trustedKeys: env.trustedKeys });
    const dev = pkg.entries.find((e) => e.path.endsWith('.dev'));
    assert.ok(dev, 'expected a .dev module');
    assert.equal(dev.data.subarray(0, 8).toString('latin1'), 'APEXDEV\0');

    // Source-only Android project must fail with an actionable code.
    const sourceOnly = writeZip([
      { name: 'AndroidManifest.xml', data: '<manifest package="com.example"/>' },
      { name: 'build.gradle', data: "apply plugin: 'com.android.application'" },
      { name: 'app/src/main/java/com/example/Main.java', data: 'public class Main {}' },
    ]);
    const sourceZip = path.join(env.dir, 'android-source.zip');
    fs.writeFileSync(sourceZip, sourceOnly);
    await assert.rejects(
      () => buildLocal({ zipPath: sourceZip, config: env.config, appInfo: {} }),
      (err) => err.code === 'COMPILER_UNAVAILABLE' && /no prebuilt/i.test(err.message) && /gradlew assembleDebug/.test(err.hint)
    );
  } finally {
    env.cleanup();
  }
});

test('compiler registry exposes availability honestly', () => {
  const caps = compilerCapabilities();
  const ts = caps.find((c) => c.id === 'ts-module');
  assert.ok(ts, 'typescript compiler must be registered');
  assert.equal(typeof ts.available, 'boolean');
  const android = caps.find((c) => c.id === 'android-dex');
  assert.match(android.reason, /DEX/);
  assert.equal(getCompiler('js-module').produces.includes('.ajs'), true);
  assert.throws(() => getCompiler('cobol'), /No compiler is registered/);
});
