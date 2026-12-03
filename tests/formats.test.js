/**
 * tests/formats.test.js — ZIP codec, APEX formats, provenance of conversions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeZip, readZip, crc32 } from '../formats/zip.js';
import { buildDev, readDev, inspectDex } from '../formats/dev.js';
import { buildAwasm, readAwasm, inspectWasm } from '../formats/awasm.js';
import { buildAlib, readAlib, inspectElf } from '../formats/alib.js';
import { parseAml, stringifyAml, amlElement, amlToJson } from '../formats/aml.js';
import { encodeAjson, decodeAjson, transformJson, canonicalJson } from '../formats/ajson.js';
import { xmlToAml } from '../transformer/xml.js';
import { minifyCss } from '../transformer/css.js';
import { makeDex, makeElf, makeWasm } from './fixtures.js';

test('zip: write/read roundtrip preserves contents and compression', () => {
  const payload = 'x'.repeat(4096) + 'hello apex';
  const zip = writeZip([
    { name: 'a.txt', data: 'hello apex' },
    { name: 'nested/b.bin', data: Buffer.from([0, 1, 2, 3, 255]) },
    { name: 'big.txt', data: payload },
    { name: 'empty/', directory: true },
  ]);
  const { entries } = readZip(zip);
  const byName = new Map(entries.map((e) => [e.name, e]));
  assert.equal(byName.get('a.txt').data.toString(), 'hello apex');
  assert.deepEqual([...byName.get('nested/b.bin').data], [0, 1, 2, 3, 255]);
  assert.equal(byName.get('big.txt').data.toString(), payload);
  assert.ok(byName.get('big.txt').compressedSize < payload.length, 'large entry should be deflated');
  assert.equal(byName.get('empty/').isDirectory, true);
  assert.equal(crc32(Buffer.from('hello apex')), byName.get('a.txt').crc32);
});

test('zip: rejects corrupt data and non-zip input', () => {
  assert.throws(() => readZip(Buffer.from('not a zip at all')), /ZIP|zip/);
  const zip = writeZip([{ name: 'a.txt', data: 'hello apex' }]);
  // Flip a byte inside the compressed payload region.
  const corrupt = Buffer.from(zip);
  const dataOffset = 30 + 'a.txt'.length;
  corrupt[dataOffset] = corrupt[dataOffset] ^ 0xff;
  assert.throws(() => readZip(corrupt), /CRC|decompress|size|ZIP/);
});

test('dev: DEX validation, class indexing and container roundtrip', () => {
  const dex = makeDex('Lcom/example/Main;');
  const info = inspectDex(dex);
  assert.equal(info.dexVersion, '035');
  assert.deepEqual(info.classes, ['Lcom/example/Main;']);

  const built = buildDev(dex, { appId: 'com.example.app' });
  assert.equal(built.buffer.subarray(0, 8).toString('latin1'), 'APEXDEV\0');
  const read = readDev(built.buffer);
  assert.deepEqual(read.meta.classes, ['Lcom/example/Main;']);
  assert.equal(read.dexInfo.digest, info.digest);
  assert.ok(read.debugStripped);

  // Tampered payload must fail the digest check.
  const tampered = Buffer.from(built.buffer);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => readDev(tampered), /DEX|digest|size/);
});

test('dev: rejects a non-DEX or corrupt DEX payload', () => {
  assert.throws(() => inspectDex(Buffer.from('dex\n035\0')), /too small|DEX/);
  const dex = makeDex();
  const bad = Buffer.from(dex);
  bad[40] = 0xff; // breaks checksum region
  assert.throws(() => inspectDex(bad), /checksum|SHA-1/);
});

test('awasm: validates wasm sections and wraps them', () => {
  const wasm = makeWasm();
  const info = inspectWasm(wasm);
  assert.equal(info.sections[0].name, 'type');
  const built = buildAwasm(wasm, { appId: 'com.example.app' });
  const read = readAwasm(built.buffer);
  assert.deepEqual(read.info.sections, info.sections);
  assert.throws(() => inspectWasm(Buffer.from([0, 1, 2, 3])), /WebAssembly|magic/);
});

test('alib: analyses ELF architecture and ABI', () => {
  const elf64 = makeElf({ machine: 183 });
  const info64 = inspectElf(elf64);
  assert.equal(info64.arch, 'aarch64');
  assert.equal(info64.elfClass, 64);

  const elf32 = makeElf({ machine: 40, elfClass: 1 });
  assert.equal(inspectElf(elf32).arch, 'arm');

  const built = buildAlib(elf64, { appId: 'com.example.app' });
  const read = readAlib(built.buffer);
  assert.equal(read.meta.arch, 'aarch64');
  assert.throws(() => inspectElf(Buffer.from('not an elf file, definitely not, padding padding padding')), /ELF/);
});

test('AML: parse → AST → serialise roundtrip is stable', () => {
  const source = [
    '@aml version=1',
    '<manifest name="Sample" id="com.example.app" version="1.0.0">',
    '  <runtime version="1.0.0" engine="apex-runtime"/>',
    '  <capabilities>',
    '    <capability name="storage.read"/>',
    '  </capabilities>',
    '  <layout>',
    '    <size w=640 h=480/>',
    '  </layout>',
    '</manifest>',
  ].join('\n');
  const ast = parseAml(source);
  assert.equal(ast.name, 'manifest');
  assert.equal(ast.attrs.name, 'Sample');
  const json = amlToJson(ast);
  assert.equal(json.capabilities.capability.name, 'storage.read');

  const serialised = stringifyAml(ast);
  const reparsed = parseAml(serialised);
  assert.deepEqual(reparsed, ast);

  // Typed attributes survive the roundtrip.
  const size = reparsed.children.find((c) => c.type === 'element' && c.name === 'layout');
  const sizeNode = /** @type {any} */ (size).children[0];
  assert.equal(sizeNode.attrs.w, 640);
});

test('AML: reports structural errors precisely', () => {
  assert.throws(() => parseAml('<manifest/>'), /@aml version/);
  assert.throws(() => parseAml('@aml version=1\n<a>\n</b>'), /does not match/);
  assert.throws(() => parseAml('@aml version=1\n<a>'), /Unclosed/);
  assert.throws(() => parseAml('@aml version=2\n<a/>'), /Unsupported AML version/);
  assert.throws(() => parseAml('@aml version=1\n<a b="1" b="2"/>'), /Duplicate attribute/);
});

test('AJSON: canonical output and digest verification', () => {
  const text = encodeAjson({ b: 2, a: [1, 2, { z: true, y: null }] });
  assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  const decoded = decodeAjson(text);
  assert.deepEqual(decoded.data, { b: 2, a: [1, 2, { z: true, y: null }] });
  const tampered = text.replace('"b":2', '"b":3');
  assert.throws(() => decodeAjson(tampered), /digest mismatch/);
});

test('AJSON: production transform strips development keys', () => {
  const pkg = JSON.stringify({
    name: 'app',
    version: '1.0.0',
    scripts: { build: 'webpack' },
    devDependencies: { jest: '1' },
    dependencies: { left: '1' },
    private: true,
  });
  const result = transformJson(pkg, { fileName: 'package.json' });
  assert.deepEqual(Object.keys(result.data).sort(), ['dependencies', 'name', 'version']);
  assert.ok(result.removedKeys.includes('scripts'));
  assert.ok(result.removedKeys.includes('devDependencies'));
});

test('XML → AML: real tree conversion, entities and self-closing tags', () => {
  const xml = `<?xml version="1.0"?>
<theme name="dark" version="1.0">
  <colors primary="#fff" background="#000"/>
  <text>Tom &amp; Jerry</text>
  <![CDATA[raw <not a tag>]]>
</theme>`;
  const result = xmlToAml(xml, { fileName: 'theme.xml' });
  assert.equal(result.rootElement, 'theme');
  assert.equal(result.elementCount, 3);
  assert.match(result.text, /^@aml version=1/);
  assert.match(result.text, /<colors background="#000" primary="#fff"\/>/); // canonical attribute order
  const ast = parseAml(result.text);
  const textElement = /** @type {any} */ (ast).children.find((c) => c.type === 'element' && c.name === 'text');
  assert.match(textElement.children[0].value, /Tom & Jerry/);
  // CDATA survives as a text node at the parent level.
  const cdata = /** @type {any} */ (ast).children.find((c) => c.type === 'text');
  assert.match(cdata.value, /raw <not a tag>/);
});

test('CSS minifier is token aware (strings and url() survive)', () => {
  const css = `/* comment */
  .a { color: #fff; background: url("img/a b.png"); }
  .b::after { content: "; }"; }
  @media (max-width: 600px) { .c { padding: 0  4px ; } }`;
  const min = minifyCss(css);
  assert.ok(!min.includes('comment'));
  assert.ok(min.includes('url("img/a b.png")'));
  assert.ok(min.includes('"; }"'), 'string content with braces must survive');
  assert.ok(min.length < css.length);
  assert.ok(min.includes('@media (max-width:600px)'));
});
