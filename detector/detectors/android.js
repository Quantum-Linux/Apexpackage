/**
 * detector/detectors/android.js — Android projects (Gradle layout, APK/AAB
 * output, prebuilt DEX).
 */
import { countByExt, findFile, readText } from '../index.js';

export const ANDROID_DETECTOR = {
  id: 'android',
  /** @param {import('../index.js').DetectorContext} ctx */
  detect(ctx) {
    /** @type {Array<{ kind: string, detail: string, weight: number }>} */
    const evidence = [];
    let score = 0;

    if (ctx.paths.includes('AndroidManifest.xml')) {
      score += 55;
      evidence.push({ kind: 'manifest', detail: 'AndroidManifest.xml at project root', weight: 55 });
    } else if (ctx.paths.some((p) => p.endsWith('/src/main/AndroidManifest.xml'))) {
      score += 60;
      evidence.push({ kind: 'manifest', detail: 'Gradle Android module layout (src/main/AndroidManifest.xml)', weight: 60 });
    }

    const gradle = findFile(ctx, ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']);
    if (gradle) {
      const text = readText(ctx, gradle) ?? '';
      if (/com\.android\.(application|library)/.test(text)) {
        score += 25;
        evidence.push({ kind: 'config', detail: `${gradle} applies the Android Gradle plugin`, weight: 25 });
      } else {
        score += 5;
        evidence.push({ kind: 'config', detail: `${gradle} present`, weight: 5 });
      }
    }

    const dexFiles = ctx.paths.filter((p) => /\.dex$/i.test(p));
    if (dexFiles.length) {
      const weight = Math.min(45, 25 + dexFiles.length * 8);
      score += weight;
      evidence.push({ kind: 'artifact', detail: `prebuilt DEX: ${dexFiles.slice(0, 3).join(', ')}`, weight });
    }

    if (ctx.paths.some((p) => p.endsWith('.apk') || p.endsWith('.aab'))) {
      score += 15;
      evidence.push({ kind: 'artifact', detail: 'APK/AAB present in archive', weight: 15 });
    }

    if (countByExt(ctx, ['.kt', '.java']) > 0) {
      score += 5;
      evidence.push({ kind: 'source', detail: 'JVM sources present', weight: 5 });
    }

    if (score <= 0) return null;
    return {
      language: 'android',
      pipelines: ['android-dex'],
      score,
      evidence,
      targets: ['android', 'apex'],
      entryCandidate: dexFiles.sort((a, b) => a.length - b.length)[0] ?? null,
      description: dexFiles.length ? 'Android project with prebuilt DEX bytecode' : 'Android project (Gradle sources only)',
    };
  },
};
