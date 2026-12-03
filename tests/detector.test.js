/**
 * tests/detector.test.js — project detection across supported languages.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectProject, extname, basename } from '../detector/index.js';
import { makeDex, makeElf, makeWasm } from './fixtures.js';

/** @param {Record<string, string|Buffer>} files */
function map(files) {
  return new Map(Object.entries(files).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]));
}

test('detects a JavaScript project and its entry point', () => {
  const result = detectProject(
    map({
      'package.json': JSON.stringify({ name: 'app', type: 'module', dependencies: { left: '1' } }),
      'src/main.js': 'module.exports = {};',
      'src/lib/helper.js': 'module.exports = {};',
    })
  );
  assert.equal(result.language, 'javascript');
  assert.deepEqual(result.pipeline, ['js-module']);
  assert.equal(result.entryCandidate, 'src/main.js');
  assert.ok(result.confidence > 0.6);
  assert.ok(result.evidence.length >= 2);
});

test('detects TypeScript ahead of JavaScript in mixed projects', () => {
  const result = detectProject(
    map({
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022' } }),
      'package.json': '{"name":"app"}',
      'src/main.ts': 'export const x: number = 1;',
      'src/util.ts': 'export const y = 2;',
      'src/legacy.js': 'module.exports = {};',
    })
  );
  assert.equal(result.language, 'typescript');
  assert.equal(result.entryCandidate, 'src/main.ts');
  assert.ok(result.alternatives.some((a) => a.language === 'javascript'));
});

test('detects static web projects', () => {
  const result = detectProject(
    map({
      'index.html': '<!doctype html><html><body><script src="app.js"></script></body></html>',
      'styles.css': 'body { color: red }',
      'app.js': 'console.log("hi");',
    })
  );
  assert.equal(result.language, 'html');
  assert.equal(result.entryCandidate, 'index.html');
});

test('detects Android projects with prebuilt DEX', () => {
  const result = detectProject(
    map({
      'AndroidManifest.xml': '<manifest package="com.example"/>',
      'build.gradle': "apply plugin: 'com.android.application'",
      'app/src/main/java/com/example/Main.kt': 'fun main() {}',
      'app/build/outputs/apk/debug/classes.dex': makeDex(),
    })
  );
  assert.equal(result.language, 'android');
  assert.deepEqual(result.pipeline, ['android-dex']);
  assert.equal(result.entryCandidate, 'app/build/outputs/apk/debug/classes.dex');
  assert.ok(result.evidence.some((e) => e.kind === 'artifact'));
});

test('detects Kotlin and Java projects without an Android plugin', () => {
  const kotlin = detectProject(map({ 'src/main/kotlin/App.kt': 'fun main() {}', 'build.gradle.kts': 'plugins { kotlin("jvm") }' }));
  assert.equal(kotlin.language, 'kotlin');

  const java = detectProject(map({ 'src/main/java/App.java': 'class App {}', 'pom.xml': '<project/>' }));
  assert.equal(java.language, 'java');
  assert.deepEqual(java.pipeline, ['java-classes']);
});

test('detects WebAssembly projects with signature verification', () => {
  const result = detectProject(map({ 'lib/module.wasm': makeWasm() }));
  assert.equal(result.language, 'wasm');
  assert.ok(result.evidence.some((e) => e.kind === 'magic'));
});

test('detects native library projects', () => {
  const result = detectProject(map({ 'lib/arm64-v8a/libcore.so': makeElf({ machine: 183 }), 'CMakeLists.txt': 'project(core)' }));
  assert.equal(result.language, 'native');
  assert.deepEqual(result.pipeline, ['native-lib']);
});

test('detects APEX Runtime projects from pre-transformed formats', () => {
  const result = detectProject(
    map({
      'apex.manifest.aml': '@aml version=1\n<manifest name="x" id="com.example.x" version="1.0.0" entry="main.ajs"/>\n',
      'main.ajs': '/*!APEX-JS 1 id=main.ajs lang=js deps=[] enc=plain src=sha256:x */\nmodule.exports={};',
      'assets/theme.AML': '@aml version=1\n<theme/>',
    })
  );
  assert.equal(result.language, 'apex-runtime');
  assert.deepEqual(result.pipeline, ['apex-repackage']);
});

test('unknown projects are reported as unknown with no pipeline', () => {
  const result = detectProject(map({ 'notes.bin': Buffer.from([1, 2, 3]), 'data.parquet': Buffer.from([9, 9]) }));
  assert.equal(result.language, 'unknown');
  assert.deepEqual(result.pipeline, []);
  assert.equal(result.confidence, 0);
});

test('helpers: extension and basename', () => {
  assert.equal(extname('a/b/c.TS'), '.ts');
  assert.equal(extname('Makefile'), '');
  assert.equal(basename('a/b/c.ts'), 'c.ts');
});
