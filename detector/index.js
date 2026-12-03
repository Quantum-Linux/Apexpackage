/**
 * detector/index.js — APEX project detection engine.
 *
 * Detection is evidence based. Each detector scores a project from file
 * extensions, well known manifests and structural hints. The highest scoring
 * detector wins; the full evidence list is returned and written to the build
 * log, so "why was this compiled as TypeScript?" is always answerable.
 *
 * A detector never claims a language it cannot build: compiler availability is
 * resolved separately by compiler/registry.js and reported during analysis.
 */
import { JS_DETECTOR } from './detectors/javascript.js';
import { TS_DETECTOR } from './detectors/typescript.js';
import { HTML_DETECTOR } from './detectors/html.js';
import { ANDROID_DETECTOR } from './detectors/android.js';
import { JAVA_DETECTOR } from './detectors/java.js';
import { KOTLIN_DETECTOR } from './detectors/kotlin.js';
import { WASM_DETECTOR } from './detectors/wasm.js';
import { NATIVE_DETECTOR } from './detectors/native.js';
import { APEX_RUNTIME_DETECTOR } from './detectors/apex-runtime.js';

/**
 * @typedef {object} DetectorContext
 * @property {string[]} paths normalised POSIX paths (files only)
 * @property {Map<string, Buffer>} files
 * @property {(p: string) => Buffer|null} read
 * @property {string[]} excludedPaths
 */

/**
 * @typedef {object} DetectorResult
 * @property {string} language stable language id
 * @property {string[]} pipelines compiler/transformer pipeline ids
 * @property {number} score
 * @property {Array<{ kind: string, detail: string, weight: number }>} evidence
 * @property {string[]} targets
 * @property {string|null} entryCandidate
 * @property {string} description
 */

export const DETECTORS = Object.freeze([
  APEX_RUNTIME_DETECTOR,
  ANDROID_DETECTOR,
  KOTLIN_DETECTOR,
  JAVA_DETECTOR,
  TS_DETECTOR,
  WASM_DETECTOR,
  NATIVE_DETECTOR,
  HTML_DETECTOR,
  JS_DETECTOR,
]);

/** @param {string} p */
export function extname(p) {
  const base = p.split('/').pop() ?? '';
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i).toLowerCase();
}

/** @param {string} p */
export function basename(p) {
  return p.split('/').pop() ?? p;
}

/**
 * Run all detectors against a project.
 * @param {Map<string, Buffer>} files
 * @param {{ excludedPaths?: string[] }} [opts]
 */
export function detectProject(files, opts = {}) {
  const paths = [...files.keys()].sort();
  /** @type {DetectorContext} */
  const ctx = {
    paths,
    files,
    excludedPaths: opts.excludedPaths ?? [],
    read: (p) => files.get(p) ?? null,
  };

  /** @type {DetectorResult[]} */
  const results = [];
  for (const detector of DETECTORS) {
    const result = detector.detect(ctx);
    if (result && result.score > 0) results.push(result);
  }
  results.sort((a, b) => b.score - a.score || a.language.localeCompare(b.language));

  const best = results[0] ?? null;
  const fileStats = summarise(paths);

  return {
    language: best?.language ?? 'unknown',
    pipeline: best?.pipelines ?? [],
    confidence: best ? confidenceFor(best, results[1]) : 0,
    entryCandidate: best?.entryCandidate ?? null,
    targets: best?.targets ?? [],
    description: best?.description ?? 'No supported project structure detected',
    evidence: best?.evidence ?? [],
    alternatives: results.slice(1, 4).map((r) => ({ language: r.language, score: r.score })),
    files: fileStats,
    detectedAt: new Date().toISOString(),
  };
}

/** @param {DetectorResult} best @param {DetectorResult|undefined} second */
function confidenceFor(best, second) {
  if (!second) return Math.min(0.99, 0.6 + best.score / 100);
  const gap = best.score - second.score;
  return Math.max(0.3, Math.min(0.99, 0.5 + gap / 50));
}

/** @param {string[]} paths */
export function summarise(paths) {
  /** @type {Record<string, number>} */
  const byExtension = {};
  for (const p of paths) {
    const ext = extname(p) || '(none)';
    byExtension[ext] = (byExtension[ext] ?? 0) + 1;
  }
  return { total: paths.length, byExtension, paths };
}

/**
 * Helper shared by detectors: count files with a given extension.
 * @param {DetectorContext} ctx
 * @param {string[]} extensions
 */
export function countByExt(ctx, extensions) {
  const set = new Set(extensions);
  return ctx.paths.filter((p) => set.has(extname(p))).length;
}

/**
 * Helper: does the project contain one of these exact relative paths?
 * @param {DetectorContext} ctx
 * @param {string[]} names
 */
export function findFile(ctx, names) {
  const set = new Set(names.map((n) => n.toLowerCase()));
  return ctx.paths.find((p) => set.has(p.toLowerCase()) || set.has(basename(p).toLowerCase())) ?? null;
}

/**
 * Helper: read a small text file from the project.
 * @param {DetectorContext} ctx
 * @param {string|null} p
 * @param {number} [maxBytes]
 */
export function readText(ctx, p, maxBytes = 256 * 1024) {
  if (!p) return null;
  const data = ctx.read(p);
  if (!data || data.length > maxBytes) return null;
  return data.toString('utf8');
}
