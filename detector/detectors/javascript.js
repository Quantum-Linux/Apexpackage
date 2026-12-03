/**
 * detector/detectors/javascript.js — JavaScript / Node / browser modules.
 */
import { countByExt, findFile, readText, extname, basename } from '../index.js';

export const JS_DETECTOR = {
  id: 'javascript',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const jsCount = countByExt(ctx, ['.js', '.mjs', '.cjs', '.jsx']);
    if (jsCount > 0) {
      score += Math.min(40, 12 + jsCount * 3);
      evidence.push({ kind: 'extension', detail: `${jsCount} JavaScript file(s)`, weight: Math.min(40, 12 + jsCount * 3) });
    }

    const pkgPath = findFile(ctx, ['package.json']);
    if (pkgPath) {
      score += 30;
      evidence.push({ kind: 'manifest', detail: `package.json at ${pkgPath}`, weight: 30 });
      const pkg = safeJson(readText(ctx, pkgPath));
      if (pkg) {
        if (pkg.type === 'module') {
          score += 5;
          evidence.push({ kind: 'manifest', detail: 'package.json declares type=module', weight: 5 });
        }
        if (pkg.dependencies && Object.keys(pkg.dependencies).length) {
          score += 5;
          evidence.push({ kind: 'dependencies', detail: `${Object.keys(pkg.dependencies).length} runtime dependencies`, weight: 5 });
        }
      }
    }

    const entry = findFile(ctx, ['src/main.js', 'src/index.js', 'main.js', 'index.js', 'app.js', 'server.js']);
    if (entry) {
      score += 15;
      evidence.push({ kind: 'entry', detail: `entry candidate ${entry}`, weight: 15 });
    }

    // TypeScript presence means the TS detector should win; keep JS honest.
    if (countByExt(ctx, ['.ts', '.tsx']) > 0) score -= 20;

    if (score <= 0) return null;
    return {
      language: 'javascript',
      pipelines: ['js-module'],
      score,
      evidence,
      targets: ['web', 'apex'],
      entryCandidate: entry ?? firstWithExt(ctx.paths, ['.js', '.mjs', '.cjs']),
      description: 'JavaScript project (ES modules / CommonJS)',
    };
  },
};

/** @param {string} text */
function safeJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** @param {string[]} paths @param {string[]} exts */
function firstWithExt(paths, exts) {
  const set = new Set(exts);
  return paths.find((p) => set.has(extname(p))) ?? null;
}

export { basename };
