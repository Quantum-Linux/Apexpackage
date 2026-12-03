/**
 * detector/detectors/native.js — native shared libraries (.so) and NDK output.
 */
import { countByExt } from '../index.js';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

export const NATIVE_DETECTOR = {
  id: 'native',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const soCount = countByExt(ctx, ['.so']);
    if (soCount) {
      const weight = Math.min(60, 40 + soCount * 6);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${soCount} shared object(s)`, weight });
    }
    let verified = 0;
    for (const p of ctx.paths) {
      if (!p.endsWith('.so')) continue;
      const data = ctx.read(p);
      if (data && data.length > 64 && data.subarray(0, 4).equals(ELF_MAGIC)) verified++;
    }
    if (verified) {
      score += 20;
      evidence.push({ kind: 'magic', detail: `${verified} ELF shared object(s) verified`, weight: 20 });
    }
    if (ctx.paths.some((p) => p === 'CMakeLists.txt' || p === 'Android.mk' || p === 'Application.mk')) {
      score += 12;
      evidence.push({ kind: 'config', detail: 'native build descriptor present', weight: 12 });
    }
    if (countByExt(ctx, ['.c', '.cc', '.cpp', '.h', '.hpp', '.rs']) > 0) {
      score += 5;
      evidence.push({ kind: 'source', detail: 'native sources present', weight: 5 });
    }
    if (countByExt(ctx, ['.wasm']) > 0) score -= 10;

    if (score <= 0) return null;
    return {
      language: 'native',
      pipelines: ['native-lib'],
      score,
      evidence,
      targets: ['native', 'apex'],
      entryCandidate: ctx.paths.find((p) => p.endsWith('.so')) ?? null,
      description: 'Native library project (ELF shared objects)',
    };
  },
};
