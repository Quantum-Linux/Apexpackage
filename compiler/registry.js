/**
 * compiler/registry.js — pipeline registry.
 *
 * Maps a detected pipeline id to a real compilation function and reports
 * whether that pipeline can run in this deployment (for example, TypeScript
 * requires the optional compiler package). The analysis step surfaces this to
 * the user before the build starts.
 */
import { typescriptAvailability } from './typescript.js';
import { UnsupportedProjectError } from './errors.js';
import {
  compileJavaScriptProject,
  compileTypeScriptProject,
  compileWebStaticProject,
  compileWasmProject,
  compileNativeProject,
  compileAndroidProject,
  compileApexRuntimeProject,
} from './projects.js';

/**
 * @typedef {object} CompilerEntry
 * @property {string} id
 * @property {string} language
 * @property {string} description
 * @property {() => { available: boolean, reason?: string }} availability
 * @property {(ctx: any) => any} compile
 * @property {string[]} produces
 */

/** @type {Record<string, CompilerEntry>} */
export const COMPILERS = {
  'js-module': {
    id: 'js-module',
    language: 'javascript',
    description: 'Tokenising JavaScript compiler with module linking and optional obfuscation',
    availability: () => ({ available: true }),
    compile: compileJavaScriptProject,
    produces: ['.ajs', '.ajson', '.AML'],
  },
  'ts-module': {
    id: 'ts-module',
    language: 'typescript',
    description: 'TypeScript transpiler (typescript package) with module linking',
    availability: () => typescriptAvailability(),
    compile: compileTypeScriptProject,
    produces: ['.ats', '.ajs', '.ajson'],
  },
  'web-static': {
    id: 'web-static',
    language: 'html',
    description: 'HTML/CSS/JS document packaging with generated boot module',
    availability: () => ({ available: true }),
    compile: compileWebStaticProject,
    produces: ['.ajs', '.ajson', '.html', '.css', '.AML'],
  },
  'android-dex': {
    id: 'android-dex',
    language: 'android',
    description: 'DEX validation + APEX .dev container conversion (requires prebuilt bytecode)',
    availability: () => ({
      available: true,
      reason: 'Requires DEX bytecode in the upload; APEX PACKAGE does not bundle the Android toolchain.',
    }),
    compile: compileAndroidProject,
    produces: ['.dev', '.AML'],
  },
  'java-classes': {
    id: 'java-classes',
    language: 'java',
    description: 'JVM/Android bytecode packaging into .dev (requires DEX)',
    availability: () => ({ available: true, reason: 'Requires compiled DEX bytecode in the upload.' }),
    compile: compileAndroidProject,
    produces: ['.dev'],
  },
  'kotlin-classes': {
    id: 'kotlin-classes',
    language: 'kotlin',
    description: 'Kotlin/Android bytecode packaging into .dev (requires DEX)',
    availability: () => ({ available: true, reason: 'Requires compiled DEX bytecode in the upload.' }),
    compile: compileAndroidProject,
    produces: ['.dev'],
  },
  'wasm-module': {
    id: 'wasm-module',
    language: 'wasm',
    description: 'WebAssembly validation + .awasm container',
    availability: () => ({ available: true }),
    compile: compileWasmProject,
    produces: ['.awasm'],
  },
  'native-lib': {
    id: 'native-lib',
    language: 'native',
    description: 'ELF analysis + .alib container',
    availability: () => ({ available: true }),
    compile: compileNativeProject,
    produces: ['.alib'],
  },
  'apex-repackage': {
    id: 'apex-repackage',
    language: 'apex-runtime',
    description: 'Repackage pre-transformed APEX formats',
    availability: () => ({ available: true }),
    compile: compileApexRuntimeProject,
    produces: ['.apex'],
  },
};

/**
 * @param {string} pipelineId
 * @returns {CompilerEntry}
 */
export function getCompiler(pipelineId) {
  const entry = COMPILERS[pipelineId];
  if (!entry) {
    throw new UnsupportedProjectError(
      `No compiler is registered for pipeline "${pipelineId}". Supported pipelines: ${Object.keys(COMPILERS).join(', ')}`,
      { hint: 'APEX PACKAGE only builds projects whose language pipeline is implemented.' }
    );
  }
  return entry;
}

/**
 * Report which compilers can run here (used by /api/system/capabilities).
 */
export function compilerCapabilities() {
  return Object.values(COMPILERS).map((entry) => {
    let availability;
    try {
      availability = entry.availability();
    } catch (err) {
      availability = { available: false, reason: (err && err.message) || String(err) };
    }
    return {
      id: entry.id,
      language: entry.language,
      description: entry.description,
      available: availability.available,
      reason: availability.reason ?? null,
      produces: entry.produces,
    };
  });
}
