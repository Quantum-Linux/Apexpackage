/**
 * detector/detectors/java.js — plain Java/JVM projects.
 */
import { countByExt, findFile, readText } from '../index.js';

export const JAVA_DETECTOR = {
  id: 'java',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    const javaCount = countByExt(ctx, ['.java']);
    if (javaCount) {
      const weight = Math.min(40, 18 + javaCount * 3);
      score += weight;
      evidence.push({ kind: 'extension', detail: `${javaCount} Java source file(s)`, weight });
    }
    const pom = findFile(ctx, ['pom.xml']);
    if (pom) {
      score += 25;
      evidence.push({ kind: 'manifest', detail: `Maven descriptor ${pom}`, weight: 25 });
    }
    const gradle = findFile(ctx, ['build.gradle', 'build.gradle.kts']);
    if (gradle && !/com\.android/.test(readText(ctx, gradle) ?? '')) {
      score += 15;
      evidence.push({ kind: 'config', detail: 'JVM Gradle build', weight: 15 });
    }
    if (countByExt(ctx, ['.class', '.dex']) > 0) {
      score += 10;
      evidence.push({ kind: 'artifact', detail: 'compiled JVM/DEX artifacts present', weight: 10 });
    }
    if (countByExt(ctx, ['.kt', '.kts']) > javaCount) score -= 15;

    if (score <= 0) return null;
    return {
      language: 'java',
      pipelines: ['java-classes'],
      score,
      evidence,
      targets: ['apex'],
      entryCandidate: ctx.paths.find((p) => p.endsWith('.dex')) ?? null,
      description: 'Java/JVM project',
    };
  },
};
