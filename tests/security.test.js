/**
 * tests/security.test.js — archive hardening, secret scanning, exclusion rules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeZip } from '../formats/zip.js';
import { validateArchive, normalizeEntryPath, detectRootPrefix, extractEntries } from '../security/archive-guard.js';
import { scanText, scanProject } from '../security/secrets-scanner.js';
import { partitionProjectFiles, classifyPath, stripSourceMapReferences } from '../security/sanitizer.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('archive guard: blocks path traversal, absolute paths and NUL bytes', () => {
  assert.throws(() => normalizeEntryPath('../etc/passwd'), /escapes the extraction root/);
  assert.throws(() => normalizeEntryPath('a/../../b'), /escapes/);
  assert.throws(() => normalizeEntryPath('/etc/passwd'), /absolute path/);
  assert.throws(() => normalizeEntryPath('C:/Windows/system32'), /absolute Windows path/);
  assert.throws(() => normalizeEntryPath('bad\0name.txt'), /NUL/);
  assert.equal(normalizeEntryPath('a\\b\\c.txt'), 'a/b/c.txt');
  assert.equal(normalizeEntryPath('./src/./main.js'), 'src/main.js');
});

test('archive guard: symbolic link entries are rejected', () => {
  const zip = writeZip([
    { name: 'ok.txt', data: 'fine' },
    { name: 'link', data: '/etc/passwd', mode: 0o120777 },
  ]);
  assert.throws(
    () => validateArchive(zip, {}),
    (err) => err.code === 'ARCHIVE_SYMLINK' || /symbolic link/i.test(err.message)
  );
});

test('archive guard: duplicate entries are rejected (overwrite attack)', () => {
  const zip = writeZip([
    { name: 'a.txt', data: 'first' },
    { name: './a.txt', data: 'second' },
  ]);
  assert.throws(() => validateArchive(zip, {}), /duplicate/i);
});

test('archive guard: entry count and size limits are enforced', () => {
  const zip = writeZip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.txt`, data: `data-${i}` })));
  assert.throws(() => validateArchive(zip, { maxFiles: 2 }), /exceeds the limit/);
  const big = writeZip([{ name: 'big.bin', data: Buffer.alloc(2048, 1) }]);
  assert.throws(() => validateArchive(big, { maxFileBytes: 1024 }), /exceeds the .* limit|too large/i);
});

test('archive guard: non-zip uploads are rejected cleanly', () => {
  assert.throws(() => validateArchive(Buffer.from('definitely not a zip')), /not a valid ZIP/i);
  assert.throws(() => validateArchive(Buffer.alloc(0)), /empty/i);
});

test('archive guard: extraction refuses to escape the target directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-extract-'));
  try {
    const written = extractEntries([{ path: 'a/b.txt', data: Buffer.from('ok') }], dir);
    assert.deepEqual(written, ['a/b.txt']);
    assert.equal(fs.readFileSync(path.join(dir, 'a/b.txt'), 'utf8'), 'ok');
    assert.throws(() => extractEntries([{ path: '../escape.txt', data: Buffer.from('x') }], dir), /escapes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archive guard: wrapper directory detection', () => {
  assert.equal(detectRootPrefix(['proj/a.js', 'proj/b.js']), 'proj/');
  assert.equal(detectRootPrefix(['src/a.js', 'package.json']), '');
  assert.equal(detectRootPrefix(['a.js', 'b.js']), '');
});

test('secrets scanner: detects high confidence credentials', () => {
  const hits = scanText('const key = "AKIAIOSFODNN7EXAMPLE";');
  assert.ok(hits.some((h) => h.rule === 'aws-access-key' && h.severity === 'error'));

  const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
  assert.ok(scanText(privateKey).some((h) => h.rule === 'private-key'));

  // Secrets are masked in findings, never echoed.
  const finding = scanText('token = "sk-abcdefghijklmnopqrstuvwxyz0123456789"')[0];
  assert.ok(!finding.sample.includes('abcdefghijklmnopqrstuvwxyz'));
});

test('secrets scanner: project scan reports only errors/warnings summary', () => {
  const files = new Map([
    ['src/config.js', Buffer.from('const password = "hunter2";')],
    ['db.js', Buffer.from('const url = "postgres://user:supersecret@db:5432/app";')],
    ['binary.bin', Buffer.from([0, 1, 2, 3])],
  ]);
  const result = scanProject(files);
  assert.ok(result.warnings >= 1);
  assert.equal(result.errors, 0);
  assert.ok(result.findings.every((f) => typeof f.path === 'string'));
});

test('sanitizer: development files are excluded and reported', () => {
  const paths = [
    'src/main.js',
    '.env',
    '.env.production',
    'node_modules/react/index.js',
    'tests/main.test.js',
    'build/output.js',
    'package-lock.json',
    'README.md',
    'assets/logo.png',
    'config/app.json',
    'debug.js.map',
    'config/keys/signing-key.pem',
  ];
  const { kept, excluded } = partitionProjectFiles(paths);
  assert.deepEqual(kept.sort(), ['assets/logo.png', 'config/app.json', 'src/main.js']);
  assert.ok(excluded.some((e) => e.path === '.env'));
  assert.ok(excluded.some((e) => e.path === 'node_modules/react/index.js'));
  assert.ok(excluded.some((e) => e.path === '.env.production' && /environment/.test(e.reason)));
  assert.equal(classifyPath('.env.local').exclude, true);
});

test('sanitizer: manifest include/exclude globs win over defaults', () => {
  const result = partitionProjectFiles(['src/main.js', 'src/main.test.js', 'src/legacy/main.js', 'docs/guide.md'], {
    include: ['src/legacy/main.js', 'docs/guide.md'],
    exclude: ['src/main.test.js'],
  });
  assert.ok(result.kept.includes('src/legacy/main.js'));
  assert.ok(result.kept.includes('docs/guide.md'));
  assert.ok(result.excluded.some((e) => e.path === 'src/main.test.js'));
});

test('sanitizer: source map references are stripped', () => {
  const code = 'const a = 1;\n//# sourceMappingURL=main.js.map\n/*# sourceMappingURL=main.css.map */\n';
  const cleaned = stripSourceMapReferences(code);
  assert.ok(!cleaned.includes('sourceMappingURL'));
  assert.ok(cleaned.includes('const a = 1;'));
});

test('network guard blocks outbound connections when installed', async () => {
  const { installNetworkGuard } = await import('../security/network-guard.js');
  installNetworkGuard();
  const net = await import('node:net');
  assert.throws(() => net.connect(80, 'example.com'), /Network access is disabled/);
  await assert.rejects(async () => fetch('https://example.com'), /Network access is disabled/);
});
