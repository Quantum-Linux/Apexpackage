/**
 * detector/detectors/html.js — static web projects (HTML/CSS/JS).
 */
import { countByExt, findFile } from '../index.js';

export const HTML_DETECTOR = {
  id: 'html',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const html = countByExt(ctx, ['.html', '.htm']);
    if (html > 0) {
      const weight = Math.min(50, 25 + html * 5);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${html} HTML file(s)`, weight });
    }
    const index = findFile(ctx, ['index.html', 'public/index.html', 'src/index.html']);
    if (index) {
      score += 20;
      evidence.push({ kind: 'entry', detail: `index document ${index}`, weight: 20 });
    }
    const css = countByExt(ctx, ['.css', '.scss', '.sass']);
    if (css > 0) {
      score += Math.min(15, css * 4);
      evidence.push({ kind: 'extension', detail: `${css} stylesheet(s)`, weight: Math.min(15, css * 4) });
    }
    // A JS-heavy project should prefer the JS detector.
    if (countByExt(ctx, ['.js', '.mjs', '.cjs']) > 4) score -= 10;
    if (countByExt(ctx, ['.ts', '.tsx']) > 0) score -= 25;

    if (score <= 0) return null;
    return {
      language: 'html',
      pipelines: ['web-static'],
      score,
      evidence,
      targets: ['web', 'apex'],
      entryCandidate: index ?? ctx.paths.find((p) => /\.html?$/i.test(p)) ?? null,
      description: 'Static web project (HTML/CSS/JavaScript)',
    };
  },
};
