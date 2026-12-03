/**
 * compiler/typescript.js — TypeScript compilation pipeline.
 *
 * TypeScript is compiled with the real TypeScript compiler (the optional
 * `typescript` dependency) using `transpileModule`, which performs type
 * erasure and JavaScript emission. Output is linked and emitted as ".ats".
 *
 * If the compiler is not installed the pipeline refuses to build and says so:
 * APEX PACKAGE never emits a package it cannot actually compile.
 */
import { createRequire } from 'node:module';
import { BuildError, CompilerUnavailableError } from './errors.js';
import { compileJsModule, modulePathFor } from './javascript.js';
import { collectModuleSpecifiers, minifyJs, rewriteModuleSpecifiers } from './js-tokenizer.js';
import { encodeModule } from './module-format.js';
import { sha256Hex } from '../formats/binary.js';

const require = createRequire(import.meta.url);

/** @returns {{ available: boolean, version?: string, reason?: string }} */
export function typescriptAvailability() {
  try {
    const ts = require('typescript');
    return { available: true, version: ts.version };
  } catch {
    return {
      available: false,
      reason: 'The TypeScript compiler is not installed in this APEX PACKAGE deployment. Install the optional dependency with `npm install typescript` (or set APEX_TSC_PATH) to build .ts projects.',
    };
  }
}

/**
 * Compile a TypeScript project.
 * @param {import('./javascript.js').CompileContext & { options: { minify: boolean, obfuscate: boolean, stripDebug: boolean, projectDir?: string } }} ctx
 */
export function compileTypeScript(ctx) {
  const availability = typescriptAvailability();
  if (!availability.available) {
    throw new CompilerUnavailableError('typescript', availability.reason ?? 'TypeScript compiler unavailable', {
      missing: ['typescript'],
      hint: 'Run `npm install` in the APEX PACKAGE server (typescript is an optional dependency), then rebuild.',
    });
  }
  const ts = require('typescript');
  /** @type {Array<{ path: string, data: Buffer, deps: string[], code: string, meta: Record<string, unknown> }>} */
  const modules = [];
  const tsFiles = [...ctx.files.keys()].filter((p) => /\.(ts|tsx|mts|cts)$/i.test(p) && !p.endsWith('.d.ts')).sort();
  if (tsFiles.length === 0) throw new BuildError('No TypeScript source files found', 'NO_SOURCE_FILES');

  for (const filePath of tsFiles) {
    const source = ctx.files.get(filePath)?.toString('utf8') ?? '';
    const result = ts.transpileModule(source, {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2021,
        removeComments: ctx.options.minify !== false,
        sourceMap: false,
        inlineSourceMap: false,
        esModuleInterop: true,
        jsx: ts.JsxEmit?.React ?? undefined,
        isolatedModules: true,
      },
      reportDiagnostics: true,
    });

    const diagnostics = (result.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (diagnostics.length) {
      const message = diagnostics
        .slice(0, 5)
        .map((d) => {
          const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
          if (d.file && d.start !== undefined) {
            const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
            return `${filePath}:${line + 1}:${character + 1} ${text}`;
          }
          return `${filePath}: ${text}`;
        })
        .join('; ');
      throw new BuildError(`TypeScript compilation failed: ${message}`, 'TS_COMPILE_ERROR', { file: filePath });
    }

    let code = result.outputText;
    const { code: linked, replacements } = rewriteModuleSpecifiers(code, (specifier) => {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
      const { resolveRelative } = jsHelpers();
      const resolved = resolveRelative(filePath, specifier, ctx.files);
      if (!resolved) return null;
      if (resolved.endsWith('.json')) return `apex:${resolved.slice(0, -5)}.ajson`;
      return `apex:${modulePathFor(resolved, 'typescript')}`;
    });
    for (const r of replacements) ctx.log(`linked ${filePath}: "${r.from}" → "${r.to}"`);

    const unresolved = collectModuleSpecifiers(linked).find(
      (d) => !d.specifier.startsWith('.') && !d.specifier.startsWith('apex:')
    );
    if (unresolved) {
      throw new BuildError(
        `Module "${unresolved.specifier}" required by ${filePath} cannot be packaged: APEX PACKAGE does not bundle npm packages or Node built-ins`,
        'UNSUPPORTED_DEPENDENCY',
        { file: filePath, hint: 'Vendor or pre-bundle the dependency into the project before uploading.' }
      );
    }

    code = ctx.options.minify !== false ? minifyJs(linked) : linked;
    const packagedPath = modulePathFor(filePath, 'typescript');
    const deps = [...new Set(collectModuleSpecifiers(code).filter((d) => d.specifier.startsWith('apex:')).map((d) => d.specifier.slice(5)))];
    const moduleSource = encodeModule({
      code,
      id: packagedPath,
      lang: 'ts',
      deps,
      encoded: ctx.options.obfuscate === true,
      sourceDigest: sha256Hex(source),
    });
    modules.push({
      path: packagedPath,
      data: Buffer.from(moduleSource, 'utf8'),
      deps,
      code,
      meta: {
        kind: 'module',
        language: 'typescript',
        originalPath: filePath,
        bytes: moduleSource.length,
        typescriptVersion: availability.version,
        obfuscated: ctx.options.obfuscate === true,
      },
    });
  }

  return { modules, compiler: `typescript@${availability.version}` };
}

/** Lazily import JS helpers to avoid a circular top-level dependency. */
function jsHelpers() {
  return { resolveRelative: /** @type {typeof import('./javascript.js')['resolveRelative']} */ (jsResolveRelative) };
}

// Imported lazily via this shim because javascript.js imports module-format
// which is also used here; the shim keeps the dependency graph acyclic at load
// time while still reusing the single implementation.
import { resolveRelative as jsResolveRelative } from './javascript.js';

export { compileJsModule };
