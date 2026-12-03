/**
 * detector/detectors/apex-runtime.js — projects already targeting APEX Runtime
 * (an .apex manifest plus pre-transformed APEX formats).
 */
import { countByExt, findFile } from '../index.js';

export const APEX_RUNTIME_DETECTOR = {
  id: 'apex-runtime',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const manifest = findFile(ctx, ['apex.manifest.aml', 'apex.manifest.json', 'apexend.json']);
    if (manifest) {
      score += 35;
      evidence.push({ kind: 'manifest', detail: `APEX manifest ${manifest}`, weight: 35 });
    }
    const apexFormats = countByExt(ctx, ['.ajs', '.ats', '.ajson', '.awasm', '.dev', '.alib']);
    if (apexFormats) {
      const weight = Math.min(40, apexFormats * 4);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${apexFormats} pre-transformed APEX file(s)`, weight });
    }
    if (countByExt(ctx, ['.apex']) > 0) {
      score += 20;
      evidence.push({ kind: 'artifact', detail: 'existing .apex package', weight: 20 });
    }
    // Only claim this pipeline when APEX artefacts dominate the project.
    if (apexFormats === 0) score -= 20;

    if (score <= 0) return null;
    return {
      language: 'apex-runtime',
      pipelines: ['apex-repackage'],
      score,
      evidence,
      targets: ['apex'],
      entryCandidate: ctx.paths.find((p) => /\.(ajs|ats)$/.test(p)) ?? null,
      description: 'APEX Runtime application (pre-transformed APEX formats)',
    };
  },
};
