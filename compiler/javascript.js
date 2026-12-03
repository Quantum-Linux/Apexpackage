/**
 * compiler/javascript.js — JavaScript compilation pipeline.
 *
 * Real work performed per module:
 *   1. tokenise (compiler/js-tokenizer.js),
 *   2. strip comments, remove sourceMappingURL directives, normalise whitespace,
 *   3. link relative module specifiers to their packaged module ids,
 *   4. emit a ".ajs" APEX module container (optionally obfuscated).
 *
 * Dependencies that are not relative modules (npm packages, Node built-ins) are
 * rejected with an explicit error instead of being silently dropped, because
 * the package would otherwise fail at runtime.
 */
import path from 'node:path';
import { BuildError } from './errors.js';
import { collectModuleSpecifiers, minifyJs, rewriteModuleSpecifiers } from './js-tokenizer.js';
import { encodeModule } from './module-format.js';
import { stripSourceMapReferences } from '../security/sanitizer.js';
import { sha256Hex } from '../formats/binary.js';

/**
 * @typedef {object} CompileContext
 * @property {Map<string, Buffer>} files
 * @property {Record<string, any>} manifest
 * @property {Record<string, any>} detection
 * @property {(message: string) => void} log
 * @property {(code: string, message: string) => void} warn
 */

/**
 * Resolve a relative specifier to a project file, trying Node's extension and
 * index resolution rules.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {Map<string, Buffer>} files
 */
export function resolveRelative(fromFile, specifier, files) {
  const baseDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates = [joined, `${joined}.js`, `${joined}.mjs`, `${joined}.cjs`, `${joined}.ts`, `${joined}.json`, `${joined}/index.js`, `${joined}/index.ts`];
  for (const candidate of candidates) {
    if (files.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Map a source path to its packaged module path.
 * @param {string} filePath
 */
export function modulePathFor(filePath, language) {
  const ext = path.posix.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  return `${base}${language === 'typescript' ? '.ats' : '.ajs'}`;
}

/**
 * Compile one JS module.
 * @param {{ path: string, source: string }} input
 * @param {CompileContext & { options: { minify: boolean, obfuscate: boolean, targetLanguage?: 'js'|'ts' } }} ctx
 * @returns {{ path: string, data: Buffer, deps: string[], code: string, meta: Record<string, unknown> }}
 */
export function compileJsModule(input, ctx) {
  const targetLanguage = ctx.options.targetLanguage ?? 'js';
  let code = stripSourceMapReferences(input.source);

  // Link relative requires to packaged module ids.
  const { code: linked, replacements } = rewriteModuleSpecifiers(code, (specifier) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
    const resolved = resolveRelative(input.path, specifier, ctx.files);
    if (!resolved) {
      throw new BuildError(`Cannot resolve import "${specifier}" from ${input.path}`, 'MODULE_NOT_FOUND', {
        file: input.path,
        hint: 'Only files inside the uploaded project can be packaged. Vendor the dependency into the project or remove the import.',
      });
    }
    const ext = path.posix.extname(resolved).toLowerCase();
    const packaged = ext === '.json' ? `${resolved.slice(0, -5)}.ajson` : modulePathFor(resolved, targetLanguage);
    return `apex:${packaged}`;
  });

  for (const replacement of replacements) {
    ctx.log(`linked ${input.path}: "${replacement.from}" → "${replacement.to}"`);
  }

  // Reject imports the APEX runtime cannot satisfy — visible failure beats a
  // package that throws at runtime.
  for (const dep of collectModuleSpecifiers(linked)) {
    if (dep.specifier.startsWith('apex:')) continue;
    if (dep.specifier.startsWith('./') || dep.specifier.startsWith('../')) continue;
    throw new BuildError(
      `Module "${dep.specifier}" required by ${input.path} cannot be packaged: APEX PACKAGE does not bundle npm packages or Node built-ins`,
      'UNSUPPORTED_DEPENDENCY',
      {
        file: input.path,
        details: { specifier: dep.specifier },
        hint: 'Bundle the dependency into the project first (for example with esbuild) or vendor its source inside the project.',
      }
    );
  }

  code = linked;
  if (ctx.options.minify !== false) code = minifyJs(code);

  const deps = collectModuleSpecifiers(code)
    .filter((d) => d.specifier.startsWith('apex:'))
    .map((d) => d.specifier.slice(5));

  const packagedPath = modulePathFor(input.path, targetLanguage);
  const moduleSource = encodeModule({
    code,
    id: packagedPath,
    lang: targetLanguage === 'typescript' ? 'ts' : 'js',
    deps: [...new Set(deps)],
    encoded: ctx.options.obfuscate === true,
    sourceDigest: sha256Hex(input.source),
  });

  return {
    path: packagedPath,
    data: Buffer.from(moduleSource, 'utf8'),
    deps: [...new Set(deps)],
    code,
    meta: {
      kind: 'module',
      language: targetLanguage,
      originalPath: input.path,
      bytes: moduleSource.length,
      sourceBytes: input.source.length,
      obfuscated: ctx.options.obfuscate === true,
    },
  };
}

/** @param {string} p */
export function isJavaScriptFile(p) {
  return /\.(js|mjs|cjs|jsx)$/i.test(p);
}
