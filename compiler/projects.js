/**
 * compiler/projects.js — project level compilation.
 *
 * Each pipeline function turns an analysed project into APEX modules and
 * resources: the exact inputs the packager consumes. Pipelines are pure with
 * respect to their inputs (no network, no writes) so they can run inside the
 * isolated build worker.
 */
import path from 'node:path';
import { BuildError, UnsupportedProjectError } from './errors.js';
import { compileJsModule, isJavaScriptFile, modulePathFor } from './javascript.js';
import { compileTypeScript } from './typescript.js';
import { compileAndroid, compileJvm } from './android.js';
import { transformFile } from '../transformer/index.js';
import { encodeModule } from './module-format.js';
import { sha256Hex } from '../formats/binary.js';

/**
 * @typedef {import('./javascript.js').CompileContext & { options: any }} PipelineContext
 * @typedef {{ modules: Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>, resources: Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>, entryPath: string, compiler: string }} PipelineResult
 */

/**
 * JavaScript project.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileJavaScriptProject(ctx) {
  const jsFiles = [...ctx.files.keys()].filter(isJavaScriptFile).sort();
  if (jsFiles.length === 0) throw new BuildError('No JavaScript source files found in the project', 'NO_SOURCE_FILES');

  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  const modCtx = { ...ctx, options: { ...ctx.options, targetLanguage: 'js' } };

  for (const filePath of jsFiles) {
    const source = ctx.files.get(filePath)?.toString('utf8') ?? '';
    const compiled = compileJsModule({ path: filePath, source }, modCtx);
    modules.push({ path: compiled.path, data: compiled.data, meta: compiled.meta });
    ctx.log(`compiled ${filePath} → ${compiled.path} (${compiled.meta.bytes} bytes)`);
  }

  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (jsFiles.includes(filePath)) continue;
    const result = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    if (result.handled || result.kind === 'resource') {
      const bucket = result.kind === 'resource' || result.kind === 'markup' || result.kind === 'config' ? resources : modules;
      bucket.push({ path: result.path, data: result.data, meta: { ...result.meta, kind: result.kind } });
      if (result.note) ctx.log(`${result.note}: ${filePath} → ${result.path}`);
    }
  }

  const entry = resolveEntry(ctx, jsFiles, 'javascript');
  return { modules, resources, entryPath: modulePathFor(entry, 'javascript'), compiler: 'apex-js-compiler@1' };
}

/**
 * TypeScript project.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileTypeScriptProject(ctx) {
  const result = compileTypeScript({ ...ctx, options: { ...ctx.options } });
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = result.modules.map((m) => ({ path: m.path, data: m.data, meta: m.meta }));
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];

  const tsFiles = [...ctx.files.keys()].filter((p) => /\.(ts|tsx|mts|cts)$/i.test(p));
  // Plain JavaScript files in a mixed project are still compiled as .ajs
  // modules so a TypeScript app can consume hand-written JS helpers.
  for (const filePath of [...ctx.files.keys()].filter(isJavaScriptFile).sort()) {
    const source = ctx.files.get(filePath)?.toString('utf8') ?? '';
    const compiled = compileJsModule({ path: filePath, source }, { ...ctx, options: { ...ctx.options, targetLanguage: 'typescript' } });
    modules.push({ path: compiled.path, data: compiled.data, meta: compiled.meta });
    ctx.log(`compiled ${filePath} → ${compiled.path} (javascript helper in typescript project)`);
  }
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (tsFiles.includes(filePath) || isJavaScriptFile(filePath)) continue;
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    const bucket = transformed.kind === 'module' || transformed.kind === 'wasm' || transformed.kind === 'native' ? modules : resources;
    bucket.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
    if (transformed.note) ctx.log(`${transformed.note}: ${filePath} → ${transformed.path}`);
  }

  const entry = resolveEntry(ctx, tsFiles, 'typescript');
  return { modules, resources, entryPath: modulePathFor(entry, 'typescript'), compiler: result.compiler };
}

/**
 * Static web project: HTML/CSS/JS assets plus a generated boot module so the
 * APEX Runtime has an executable entry point.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileWebStaticProject(ctx) {
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  const jsFiles = [...ctx.files.keys()].filter(isJavaScriptFile).sort();
  ctx.log(`web-static: ${jsFiles.length} script(s), packaging documents and styles`);

  for (const filePath of jsFiles) {
    const source = ctx.files.get(filePath)?.toString('utf8') ?? '';
    const compiled = compileJsModule({ path: filePath, source }, { ...ctx, options: { ...ctx.options, targetLanguage: 'js' } });
    modules.push({ path: compiled.path, data: compiled.data, meta: compiled.meta });
  }
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (jsFiles.includes(filePath)) continue;
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    const bucket = transformed.kind === 'module' ? modules : resources;
    bucket.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
    if (transformed.note) ctx.log(`${transformed.note}: ${filePath} → ${transformed.path}`);
  }

  const documents = resources.filter((r) => r.meta.type === 'document');
  const document = documents[0]?.path ?? null;
  const bootCode = [
    `// Generated by APEX PACKAGE: web-static boot module`,
    `const documentPath = ${JSON.stringify(document)};`,
    `const scripts = ${JSON.stringify(modules.map((m) => m.path))};`,
    `module.exports = {`,
    `  kind: 'web-static',`,
    `  document: documentPath,`,
    `  scripts,`,
    `  mount() {`,
    `    const html = documentPath ? __apex.readResource(documentPath) : '';`,
    `    for (const script of scripts) __apex.loadModule(script);`,
    `    return { html, scripts };`,
    `  },`,
    `};`,
  ].join('\n');
  const boot = encodeModule({ code: bootCode, id: '__apex_boot.ajs', lang: 'js', deps: [], sourceDigest: sha256Hex(bootCode) });
  modules.push({
    path: '__apex_boot.ajs',
    data: Buffer.from(boot, 'utf8'),
    meta: { kind: 'module', language: 'javascript', originalPath: '(generated)', generated: true },
  });

  return { modules, resources, entryPath: '__apex_boot.ajs', compiler: 'apex-web-static@1' };
}

/**
 * WebAssembly project.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileWasmProject(ctx) {
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  const wasmFiles = [...ctx.files.keys()].filter((p) => p.endsWith('.wasm')).sort();
  if (wasmFiles.length === 0) throw new BuildError('WebAssembly pipeline selected but no .wasm modules were found', 'NO_WASM_MODULE');

  for (const filePath of wasmFiles) {
    const data = ctx.files.get(filePath);
    if (!data) continue;
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    modules.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: 'wasm' } });
    ctx.log(`${transformed.note}: ${filePath} → ${transformed.path}`);
  }
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (wasmFiles.includes(filePath)) continue;
    if (isJavaScriptFile(filePath)) {
      const compiled = compileJsModule({ path: filePath, source: data.toString('utf8') }, { ...ctx, options: { ...ctx.options, targetLanguage: 'js' } });
      modules.push({ path: compiled.path, data: compiled.data, meta: compiled.meta });
      continue;
    }
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    resources.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
  }

  const entry = ctx.manifest.entry && ctx.manifest.entry.endsWith('.awasm')
    ? ctx.manifest.entry
    : modules.find((m) => m.path.endsWith('.awasm'))?.path;
  if (!entry) throw new BuildError('No .awasm module produced', 'NO_WASM_MODULE');
  return { modules, resources, entryPath: entry, compiler: 'apex-wasm-packager@1' };
}

/**
 * Native library project.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileNativeProject(ctx) {
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  const soFiles = [...ctx.files.keys()].filter((p) => p.endsWith('.so')).sort();
  if (soFiles.length === 0) {
    throw new UnsupportedProjectError('Native pipeline selected but no .so shared objects were found', {
      hint: 'Build the native library first (ndk-build, cmake, cargo) and upload the resulting .so files.',
    });
  }
  for (const filePath of soFiles) {
    const data = ctx.files.get(filePath);
    if (!data) continue;
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    modules.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: 'native' } });
    ctx.log(`${transformed.note}: ${filePath} → ${transformed.path}`);
  }
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (soFiles.includes(filePath)) continue;
    if (isJavaScriptFile(filePath)) {
      const compiled = compileJsModule({ path: filePath, source: data.toString('utf8') }, { ...ctx, options: { ...ctx.options, targetLanguage: 'js' } });
      modules.push({ path: compiled.path, data: compiled.data, meta: compiled.meta });
      continue;
    }
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    resources.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
  }
  const entry = modules.find((m) => m.path.endsWith('.alib'))?.path;
  if (!entry) throw new BuildError('No .alib module produced', 'NO_NATIVE_MODULE');
  return { modules, resources, entryPath: entry, compiler: 'apex-native-packager@1' };
}

/**
 * Android/Kotlin/Java project.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileAndroidProject(ctx) {
  const result = ctx.detection.language === 'android' ? compileAndroid(ctx) : compileJvm(ctx);
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = result.modules.map((m) => ({ path: m.path, data: m.data, meta: m.meta }));
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  const dexPaths = [...ctx.files.keys()].filter((p) => /\.dex$/i.test(p) || /\.apk$/i.test(p));
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (dexPaths.includes(filePath)) continue;
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    if (transformed.kind === 'dex' || transformed.kind === 'module') modules.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
    else resources.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
  }
  const entry = ctx.manifest.entry && /\.dev$/.test(ctx.manifest.entry)
    ? ctx.manifest.entry
    : (result.entryPath ?? modules.find((m) => m.path.endsWith('.dev'))?.path);
  if (!entry) throw new BuildError('No .dev module produced from the supplied DEX', 'NO_DEX_MODULE');
  return { modules, resources, entryPath: entry, compiler: result.compiler };
}

/**
 * APEX Runtime project: already-transformed formats are repackaged and
 * re-validated, with stale packages ignored.
 * @param {PipelineContext} ctx
 * @returns {PipelineResult}
 */
export function compileApexRuntimeProject(ctx) {
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const resources = [];
  for (const [filePath, data] of [...ctx.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (/\.apex$/i.test(filePath)) {
      ctx.log(`ignored existing package ${filePath} (rebuilt from source formats)`);
      continue;
    }
    const ext = path.posix.extname(filePath).toLowerCase();
    if (['.ajs', '.ats', '.dev', '.awasm', '.alib'].includes(ext)) {
      modules.push({ path: filePath, data, meta: { kind: ext === '.dev' ? 'dex' : ext === '.awasm' ? 'wasm' : ext === '.alib' ? 'native' : 'module', originalPath: filePath } });
      continue;
    }
    const transformed = transformFile({ path: filePath, data }, { appId: ctx.manifest.id, minify: ctx.options.minify, stripDebug: ctx.options.stripDebug, log: ctx.log });
    const bucket = transformed.kind === 'resource' || transformed.kind === 'markup' || transformed.kind === 'config' ? resources : modules;
    bucket.push({ path: transformed.path, data: transformed.data, meta: { ...transformed.meta, kind: transformed.kind } });
  }
  const declared = ctx.manifest.entry;
  const entry =
    modules.find((m) => m.path === declared)?.path ??
    modules.find((m) => m.path.endsWith('.ajs') || m.path.endsWith('.ats'))?.path ??
    modules[0]?.path;
  if (!entry) throw new BuildError('APEX Runtime project produced no modules', 'NO_MODULES');
  return { modules, resources, entryPath: entry, compiler: 'apex-repackage@1' };
}

/**
 * Choose the entry module from the manifest declaration or by convention.
 * @param {PipelineContext} ctx
 * @param {string[]} sourceFiles
 * @param {'javascript'|'typescript'} language
 */
function resolveEntry(ctx, sourceFiles, language) {
  const declared = ctx.manifest?.entry;
  if (declared) {
    if (sourceFiles.includes(declared)) return declared;
    const withExt = sourceFiles.find((p) => p === declared.replace(/\.(ajs|ats)$/, language === 'typescript' ? '.ts' : '.js'));
    if (withExt) return withExt;
  }
  const conventional = ['src/main.ts', 'src/index.ts', 'main.ts', 'src/main.js', 'src/index.js', 'main.js', 'index.js', 'app.js'];
  for (const candidate of conventional) if (sourceFiles.includes(candidate)) return candidate;
  const shallowest = [...sourceFiles].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0];
  ctx.log(`no conventional entry point found; using ${shallowest}`);
  return shallowest;
}
