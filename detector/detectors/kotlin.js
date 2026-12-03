/**
 * detector/detectors/kotlin.js — Kotlin (JVM and Android) projects.
 */
import { countByExt, findFile } from '../index.js';

export const KOTLIN_DETECTOR = {
  id: 'kotlin',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const ktCount = countByExt(ctx, ['.kt', '.kts']);
    if (ktCount) {
      const weight = Math.min(40, 18 + ktCount * 3);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${ktCount} Kotlin source file(s)`, weight });
    }
    if (ctx.paths.some((p) => p.endsWith('.kt') && /\/src\/main\//.test(p))) {
      score += 10;
      evidence.push({ kind: 'layout', detail: 'Kotlin sources under src/main', weight: 10 });
    }
    // Android layout is detected separately and takes precedence at equal score.
    if (countByExt(ctx, ['.dex']) > 0) {
      score += 5;
      evidence.push({ kind: 'artifact', detail: 'DEX output present', weight: 5 });
    }
    if (findFile(ctx, ['AndroidManifest.xml'])) score -= 10;

    if (score <= 0) return null;
    return {
      language: 'kotlin',
      pipelines: ['kotlin-classes'],
      score,
      evidence,
      targets: ['apex'],
      entryCandidate: ctx.paths.find((p) => p.endsWith('.dex')) ?? null,
      description: 'Kotlin project',
    };
  },
};
