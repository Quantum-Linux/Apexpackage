/**
 * compiler/android.js — Android / DEX pipeline.
 *
 * APEX PACKAGE does not ship a JDK, Android SDK or D8, and will not pretend to.
 * What it does support, for real:
 *   - a project that already contains compiled DEX (Gradle output, APK payload,
 *     or an explicit .dex file) is converted to ".dev" APEX modules with full
 *     DEX validation and class indexing,
 *   - a source-only project fails immediately with the exact toolchain step
 *     that is missing.
 *
 * This mirrors Gradle's model: APEX PACKAGE is the packaging/deployment stage,
 * the language toolchain produces the bytecode.
 */
import { BuildError, CompilerUnavailableError } from './errors.js';
import { buildDev } from '../formats/dev.js';
import { readZip } from '../formats/zip.js';

/**
 * Extract classes.dex entries from an APK (an APK is a ZIP).
 * @param {Buffer} apk
 * @param {string} apkPath
 * @returns {Array<{ name: string, data: Buffer }>}
 */
function dexFromApk(apk, apkPath) {
  let archive;
  try {
    archive = readZip(apk, { maxEntries: 5000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 });
  } catch (err) {
    throw new BuildError(`Cannot read APK ${apkPath}: ${(err && err.message) || err}`, 'APK_INVALID', { file: apkPath });
  }
  const dexEntries = archive.entries.filter((e) => /^classes\d*\.dex$/.test(e.name));
  if (dexEntries.length === 0) {
    throw new BuildError(`APK ${apkPath} contains no classes.dex payload`, 'APK_NO_DEX', {
      file: apkPath,
      hint: 'Rebuild the APK so it includes DEX bytecode.',
    });
  }
  return dexEntries.map((e) => ({ name: e.name, data: e.data }));
}

/**
 * @param {import('./javascript.js').CompileContext & { options: { stripDebug: boolean, obfuscate: boolean } }} ctx
 */
export function compileAndroid(ctx) {
  /** @type {Array<{ path: string, data: Buffer, meta: Record<string, unknown> }>} */
  const modules = [];
  const appId = ctx.manifest?.id ?? 'app';

  const dexPaths = [...ctx.files.keys()].filter((p) => /\.dex$/i.test(p)).sort();
  const apkPaths = [...ctx.files.keys()].filter((p) => /\.apk$/i.test(p)).sort();

  for (const dexPath of dexPaths) {
    const data = ctx.files.get(dexPath);
    if (!data) continue;
    const built = buildDev(data, { appId, stripDebug: ctx.options.stripDebug !== false, moduleName: dexPath });
    const outPath = dexPath.replace(/\.dex$/i, '.dev');
    modules.push({
      path: outPath,
      data: built.buffer,
      meta: { kind: 'dex', language: 'android', originalPath: dexPath, classes: built.info.classes?.length ?? 0, dexVersion: built.info.dexVersion },
    });
    ctx.log(`transformed ${dexPath} → ${outPath} (${built.info.classes?.length ?? 0} classes, dex ${built.info.dexVersion})`);
  }

  for (const apkPath of apkPaths) {
    const data = ctx.files.get(apkPath);
    if (!data) continue;
    const dexes = dexFromApk(data, apkPath);
    for (const dex of dexes) {
      const built = buildDev(dex.data, { appId, stripDebug: ctx.options.stripDebug !== false, moduleName: `${apkPath}:${dex.name}` });
      const outPath = `${apkPath.replace(/\.apk$/i, '')}/${dex.name.replace(/\.dex$/i, '.dev')}`;
      modules.push({
        path: outPath,
        data: built.buffer,
        meta: { kind: 'dex', language: 'android', originalPath: `${apkPath}!${dex.name}`, classes: built.info.classes?.length ?? 0 },
      });
      ctx.log(`extracted ${apkPath}!${dex.name} → ${outPath} (${built.info.classes?.length ?? 0} classes)`);
    }
  }

  if (modules.length === 0) {
    const sourceHints = [];
    if ([...ctx.files.keys()].some((p) => p.endsWith('.kt'))) sourceHints.push('Kotlin sources');
    if ([...ctx.files.keys()].some((p) => p.endsWith('.java'))) sourceHints.push('Java sources');
    if (ctx.files.has('build.gradle') || ctx.files.has('build.gradle.kts')) sourceHints.push('Gradle build');
    throw new CompilerUnavailableError(
      'android',
      `APEX PACKAGE cannot compile Android source to DEX: no prebuilt .dex or .apk bytecode was found in the upload` +
        (sourceHints.length ? ` (found ${sourceHints.join(', ')})` : ''),
      {
        missing: ['d8/dex-toolchain', 'Android SDK', 'JDK'],
        hint: 'Run the Android build first (e.g. `./gradlew assembleDebug`), then upload the project including app/build/outputs/apk/... or classes.dex. APEX PACKAGE packages and signs the bytecode; it does not ship the Android toolchain.',
      }
    );
  }

  modules.sort((a, b) => a.path.localeCompare(b.path));
  return { modules, compiler: 'apex-dex-packager (no DEX compiler bundled)', entryPath: modules[0].path };
}

/** Java/Kotlin share the DEX requirement. */
export function compileJvm(ctx) {
  try {
    return compileAndroid(ctx);
  } catch (err) {
    if (err instanceof CompilerUnavailableError) {
      throw new CompilerUnavailableError('java/kotlin', err.message, {
        missing: ['dex', 'jdk'],
        hint: 'Compile the JVM project to DEX (Android toolchain) or ship compiled DEX, then rebuild. APEX PACKAGE cannot run javac/kotlinc in the build sandbox.',
      });
    }
    throw err;
  }
}
