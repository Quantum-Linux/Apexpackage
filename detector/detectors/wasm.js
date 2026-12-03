/**
 * detector/detectors/wasm.js — WebAssembly modules (prebuilt or via cargo/emcc
 * output).
 */
import { countByExt } from '../index.js';

const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

export const WASM_DETECTOR = {
  id: 'wasm',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const wasmCount = countByExt(ctx, ['.wasm']);
    if (wasmCount) {
      const weight = Math.min(70, 45 + wasmCount * 6);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${wasmCount} .wasm module(s)`, weight });
    }
    // Confirm at least one real module signature.
    let verified = 0;
    for (const p of ctx.paths) {
      if (!p.endsWith('.wasm')) continue;
      const data = ctx.read(p);
      if (data && data.length > 8 && data.subarray(0, 4).equals(WASM_MAGIC)) verified++;
    }
    if (verified) {
      score += 15;
      evidence.push({ kind: 'magic', detail: `${verified} module(s) carry the \\0asm signature`, weight: 15 });
    }
    if (countByExt(ctx, ['.js', '.ts']) > 3) score -= 15;

    if (score <= 0) return null;
    const first = ctx.paths.find((p) => p.endsWith('.wasm')) ?? null;
    return {
      language: 'wasm',
      pipelines: ['wasm-module'],
      score,
      evidence,
      targets: ['wasm', 'apex'],
      entryCandidate: first,
      description: 'WebAssembly project',
    };
  },
};
