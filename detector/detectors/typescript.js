/**
 * detector/detectors/typescript.js — TypeScript projects.
 */
import { countByExt, findFile, readText } from '../index.js';

export const TS_DETECTOR = {
  id: 'typescript',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const tsCount = countByExt(ctx, ['.ts', '.tsx', '.mts', '.cts']);
    if (tsCount > 0) {
      const weight = Math.min(70, 40 + tsCount * 4);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${tsCount} TypeScript file(s)`, weight });
    }

    const tsconfig = findFile(ctx, ['tsconfig.json']);
    if (tsconfig) {
      score += 25;
      evidence.push({ kind: 'config', detail: `tsconfig.json at ${tsconfig}`, weight: 25 });
      const text = readText(ctx, tsconfig);
      const config = text ? safeJson(text) : null;
      if (config?.compilerOptions?.jsx) {
        score += 5;
        evidence.push({ kind: 'config', detail: `compilerOptions.jsx=${config.compilerOptions.jsx}`, weight: 5 });
      }
    }

    if (score <= 0) return null;
    const entry = findFile(ctx, ['src/main.ts', 'src/index.ts', 'main.ts', 'index.ts', 'src/app.ts']);
    return {
      language: 'typescript',
      pipelines: ['ts-module'],
      score,
      evidence,
      targets: ['web', 'apex'],
      entryCandidate: entry ?? ctx.paths.find((p) => /\.(ts|tsx|mts|cts)$/.test(p)) ?? null,
      description: 'TypeScript project',
    };
  },
};

/** @param {string} text */
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
