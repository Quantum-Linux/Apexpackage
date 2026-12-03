/**
 * build-engine/pipeline.js — the automatic build pipeline.
 *
 * Runs inside the isolated build worker (workers/build-worker.js), never in the
 * API process. Steps map 1:1 to build states:
 *
 *   analyzing   → validate archive, extract, detect language, load manifest
 *   compiling   → language compiler produces APEX modules
 *   transforming→ resources transformed to .ajson/.AML/.awasm/.alib/.dev
 *   packaging   → .apx container assembled with integrity manifest
 *   signing     → Ed25519 signature over header+TOC+manifest+payload
 *
 * Upload/deploy happen in the API process (build-engine/engine.js) so the
 * worker never holds cloud credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import { validateArchive, extractEntries, readProjectDirectory, detectRootPrefix } from '../security/archive-guard.js';
import { partitionProjectFiles, stripSourceMapReferences } from '../security/sanitizer.js';
import { scanProject } from '../security/secrets-scanner.js';
import { detectProject } from '../detector/index.js';
import { loadManifest, manifestToAml } from '../manifest/index.js';
import { getCompiler } from '../compiler/registry.js';
import { BuildError } from '../compiler/errors.js';
import { buildApexPackage } from '../packager/apex-writer.js';
import { readApexPackage } from '../packager/apex-reader.js';
import { loadSigningKey } from '../signing/keys.js';
import { installNetworkGuard } from '../security/network-guard.js';
import { sha256Hex } from '../formats/binary.js';

/**
 * @param {{
 *   buildId: string,
 *   projectId: string,
 *   uploadPath: string,
 *   workDir: string,
 *   artifactDir: string,
 *   limits: import('./limits.js').BuildLimits,
 *   signing: { privateKeyPem: string|null, keysDir: string, keyId: string },
 *   appInfo: { name?: string, appId?: string, version?: string, access?: string },
 *   onProgress: (state: string, message?: string) => void,
 *   log: (message: string) => void,
 * }} input
 */
export async function runBuildPipeline(input) {
  const startedAt = Date.now();
  const workspace = path.join(input.workDir, input.buildId);
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  const projectDir = path.join(workspace, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  if (input.limits.network === 'deny') {
    installNetworkGuard();
    input.log('network guard installed (outbound access blocked for builds)');
  }

  try {
    // ---------------- analyzing ----------------
    input.onProgress('analyzing', 'validating archive');
    const archiveBuffer = fs.readFileSync(input.uploadPath);
    if (archiveBuffer.length > input.limits.maxUploadBytes) {
      throw new BuildError(`Upload is ${archiveBuffer.length} bytes which exceeds the ${input.limits.maxUploadBytes} byte limit`, 'UPLOAD_TOO_LARGE');
    }
    const validated = validateArchive(archiveBuffer, {
      maxFiles: input.limits.maxFileCount,
      maxTotalBytes: input.limits.maxExtractedBytes,
      maxFileBytes: Math.min(64 * 1024 * 1024, input.limits.maxExtractedBytes),
    });
    input.log(`archive validated: ${validated.stats.files} files, ${validated.stats.bytes} bytes uncompressed`);
    const prefix = detectRootPrefix(validated.entries.map((e) => e.path));
    if (prefix) input.log(`stripping wrapper directory "${prefix}"`);
    const written = extractEntries(validated.entries, projectDir, { stripPrefix: prefix });
    input.log(`extracted ${written.length} files into the isolated workspace`);
    input.onProgress('analyzing', 'detecting project structure');

    const allFiles = readProjectDirectory(projectDir, { ignore: ['node_modules'] });
    if (allFiles.size === 0) throw new BuildError('Project archive contains no usable files', 'PROJECT_EMPTY');

    const detection = detectProject(allFiles);
    input.log(`detected language: ${detection.language} (confidence ${(detection.confidence * 100).toFixed(0)}%)`);
    for (const evidence of detection.evidence) input.log(`  evidence: ${evidence.kind}: ${evidence.detail} (+${evidence.weight})`);

    // Secret scanning on everything that would ship.
    const secretScan = scanProject(allFiles);
    for (const finding of secretScan.findings) {
      input.log(`secret-scan ${finding.severity}: ${finding.rule} in ${finding.path} (${finding.description})`);
    }
    if (secretScan.errors > 0) {
      throw new BuildError(
        `Build blocked: ${secretScan.errors} high confidence secret(s) found in project files. Remove them (or move them to server-side environment variables) before uploading.`,
        'SECRETS_DETECTED',
        { details: { findings: secretScan.findings.filter((f) => f.severity === 'error').map((f) => ({ path: f.path, rule: f.rule })) } }
      );
    }

    const manifestResult = loadManifest(allFiles, {
      fallbackInfo: {
        name: input.appInfo.name ?? path.basename(projectDir),
        appId: input.appInfo.appId,
        version: input.appInfo.version,
        entry: detection.entryCandidate,
        language: detection.language,
        targets: detection.targets,
      },
    });
    const manifest = manifestResult.manifest;
    if (!manifest) throw new BuildError('Could not determine an APEX manifest', 'MANIFEST_MISSING');
    if (manifestResult.source === 'generated') {
      input.log(`generated manifest (fields: ${manifestResult.generatedFields.join(', ')})`);
    } else {
      input.log(`using manifest ${manifestResult.sourcePath} (${manifestResult.source})`);
    }
    if (!manifestResult.validation.valid) {
      const issues = manifestResult.validation.errors;
      const err = new BuildError(
        `Manifest validation failed: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
        'MANIFEST_INVALID',
        { details: { issues } }
      );
      throw err;
    }
    for (const warning of manifestResult.validation.warnings) input.log(`manifest warning: ${warning.path}: ${warning.message}`);
    if (input.appInfo.access) manifest.deployment.access = input.appInfo.access;

    // ---------------- production file selection ----------------
    const partitioned = partitionProjectFiles([...allFiles.keys()], manifest.build);
    const excludedSummary = summariseExclusions(partitioned.excluded);
    for (const [reason, count] of Object.entries(excludedSummary)) input.log(`excluded ${count} file(s): ${reason}`);

    /** @type {Map<string, Buffer>} */
    const productionFiles = new Map();
    for (const filePath of partitioned.kept) {
      const data = allFiles.get(filePath);
      if (!data) continue;
      productionFiles.set(filePath, data);
    }
    // Compiled bytecode is the *input* for JVM/Android packaging, and Gradle
    // emits it under build/ which is normally a development directory. Pull
    // those artifacts back in explicitly (never source files).
    if (['android', 'kotlin', 'java'].includes(detection.language)) {
      for (const [filePath, data] of allFiles) {
        if (!/\.(dex|apk)$/i.test(filePath) || productionFiles.has(filePath)) continue;
        productionFiles.set(filePath, data);
        input.log(`included compiled bytecode ${filePath} (required packaging input)`);
      }
    }
    // Manifests are consuming build input, not application source: keep them
    // out of the payload and store the normalised copy in the package instead.
    for (const candidate of ['apex.manifest.json', 'apex.manifest.aml', 'apex.manifest.xml', 'apexend.json', 'apex.json']) {
      productionFiles.delete(candidate);
    }
    if (productionFiles.size === 0) throw new BuildError('No production files remain after excluding development files', 'PROJECT_EMPTY');

    const compiler = getCompiler(detection.pipeline[0]);
    const availability = compiler.availability();
    input.log(`compiler: ${compiler.id} — ${compiler.description}`);

    // ---------------- compiling / transforming ----------------
    input.onProgress('compiling', `${compiler.id} pipeline`);
    const ctx = {
      files: productionFiles,
      manifest,
      detection,
      appId: manifest.id,
      options: {
        minify: manifest.build.minify !== false,
        obfuscate: manifest.build.obfuscate === true || manifest.security.obfuscateSymbols === true,
        stripDebug: manifest.build.stripDebug !== false,
        sourceMaps: manifest.build.sourceMaps === true,
      },
      log: input.log,
      warn: (/** @type {string} */ code, /** @type {string} */ message) => input.log(`warning [${code}]: ${message}`),
    };

    /** @type {{ modules: any[], resources: any[], entryPath: string, compiler: string }} */
    let compiled;
    try {
      compiled = compiler.compile(ctx);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err) throw err;
      throw new BuildError(`Compilation failed: ${(err && err.message) || err}`, 'COMPILE_FAILED');
    }
    input.log(`compiled ${compiled.modules.length} module(s) and ${compiled.resources.length} resource(s) with ${compiled.compiler}`);
    input.onProgress('transforming', 'finalising APEX formats');

    // Strip source map references from any text payload that slipped through.
    const finalEntries = [...compiled.modules, ...compiled.resources].map((entry) => {
      if (/\.(ajs|ats|AML)$/.test(entry.path)) {
        const text = entry.data.toString('utf8');
        const cleaned = stripSourceMapReferences(text);
        if (cleaned !== text) input.log(`stripped sourceMappingURL from ${entry.path}`);
        return { ...entry, data: Buffer.from(cleaned, 'utf8') };
      }
      return entry;
    });

    // ---------------- source bundle (root source lives in the store, not in the .apx) ----------------
    // Compiled modules are stored as a content-addressed bundle in the artifact
    // store (and mirrored to APEX CLOUD). The .apx itself ships only thin
    // endpoint stubs that reference this bundle, so decompiling the .apx never
    // recovers the compiled or source code.
    const packageId = `${manifest.id.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${manifest.version}-${input.buildId.slice(-6)}`;
    const packageDir = path.join(input.artifactDir, packageId);
    fs.mkdirSync(packageDir, { recursive: true });
    const bundleModules = {};
    for (const m of compiled.modules) bundleModules[m.path] = m.data.toString('base64');
    const bundleDraft = { version: 1, modules: bundleModules };
    const bundleJson = JSON.stringify(bundleDraft);
    const sourceBundleHash = `sha256:${sha256Hex(Buffer.from(bundleJson))}`;
    bundleDraft.sourceRef = sourceBundleHash;
    const finalBundleJson = JSON.stringify(bundleDraft);
    const sourceBundleBuffer = Buffer.from(finalBundleJson, 'utf8');
    fs.writeFileSync(path.join(packageDir, 'source-bundle.json'), sourceBundleBuffer);
    input.log(`stored source bundle: ${compiled.modules.length} module(s), ${sourceBundleBuffer.length} bytes, ${sourceBundleHash}`);

    // Endpoint stubs replace compiled module bodies inside the .apx.
    const endpointEntries = finalEntries.map((entry) => {
      const isModule = /\.(ajs|ats)$/.test(entry.path);
      if (!isModule) return entry;
      const stub = { $apex: 'endpoint-stub', module: entry.path, sourceRef: sourceBundleHash, kind: entry.meta?.kind ?? 'module' };
      return { ...entry, data: Buffer.from(JSON.stringify(stub), 'utf8'), meta: { ...(entry.meta ?? {}), endpointStub: true, sourceRef: sourceBundleHash } };
    });

    // ---------------- packaging ----------------
    input.onProgress('packaging', 'assembling .apx container (endpoint stubs only)');
    const manifestAml = manifestToAml(manifest);
    const unsigned = buildApexPackage({
      appId: manifest.id,
      appName: manifest.name,
      appVersion: manifest.version,
      runtimeVersion: manifest.runtime.version,
      entry: compiled.entryPath,
      target: manifest.build.targets[0] ?? 'apex',
      buildId: input.buildId,
      projectId: input.projectId,
      packageId,
      manifestAml,
      entries: endpointEntries.map((e) => ({ path: e.path, data: e.data, kind: e.meta?.kind ?? 'resource', meta: e.meta })),
      signingKey: null,
      obfuscated: ctx.options.obfuscate,
      capabilities: manifest.capabilities,
      permissions: manifest.permissions,
      buildInfo: {
        compiler: compiled.compiler,
        pipeline: detection.pipeline,
        language: detection.language,
        detectedConfidence: Number(detection.confidence.toFixed(3)),
        excludedFiles: partitioned.excluded.length,
        manifestSource: manifestResult.sourcePath ?? 'generated',
        secretScan: { errors: secretScan.errors, warnings: secretScan.warnings },
      },
    });

    // ---------------- signing ----------------
    let signed = unsigned;
    /** @type {{ keyId: string, publicKeyPem: string }|null} */
    let signingInfo = null;
    if (manifest.security.signing !== false) {
      input.onProgress('signing', 'signing package');
      try {
        const key = loadSigningKey({ privateKeyPem: input.signing.privateKeyPem, keysDir: input.signing.keysDir, keyId: input.signing.keyId });
        signed = buildApexPackage({
          appId: manifest.id,
          appName: manifest.name,
          appVersion: manifest.version,
          runtimeVersion: manifest.runtime.version,
          entry: compiled.entryPath,
          target: manifest.build.targets[0] ?? 'apex',
          buildId: input.buildId,
          projectId: input.projectId,
          packageId,
          manifestAml,
          entries: endpointEntries.map((e) => ({ path: e.path, data: e.data, kind: e.meta?.kind ?? 'resource', meta: e.meta })),
          signingKey: key,
          obfuscated: ctx.options.obfuscate,
          capabilities: manifest.capabilities,
          permissions: manifest.permissions,
          buildInfo: unsigned.header.build,
        });
        signingInfo = { keyId: key.keyId, publicKeyPem: key.publicKeyPem };
        input.log(`package signed with ed25519 key ${key.keyId}`);
      } catch (err) {
        throw new BuildError(`Signing failed: ${(err && err.message) || err}. Generate a key with "apex-package keys generate" or configure APEX_SIGNING_KEY.`, 'SIGNING_FAILED');
      }
    } else {
      input.log('warning: manifest disables signing; package will fail runtime signature verification');
    }

    // Verify what we are about to ship by reading it back.
    const reread = readApexPackage(signed.buffer);
    if (!reread.verification.integrity) throw new BuildError('Packaged artifact failed integrity verification', 'PACKAGE_INTEGRITY');
    if (signingInfo && !reread.verification.signature.valid) {
      throw new BuildError(`Packaged artifact signature did not verify: ${reread.verification.signature.reason}`, 'PACKAGE_SIGNATURE');
    }
    input.log(`package verified: ${reread.entries.length} entries, ${signed.buffer.length} bytes, integrity ok`);

    fs.mkdirSync(packageDir, { recursive: true });
    const artifactPath = path.join(packageDir, `${sha256Hex(signed.buffer).slice(0, 16)}.apx`);
    fs.writeFileSync(artifactPath, signed.buffer);
    const sourceBundlePath = path.join(packageDir, 'source-bundle.json');

    return {
      packageId,
      artifactPath,
      artifactBytes: signed.buffer.length,
      sourceBundlePath,
      sourceBundleBytes: sourceBundleBuffer.length,
      sourceBundleHash: sourceBundleHash,
      fileDigest: `sha256:${sha256Hex(signed.buffer)}`,
      header: signed.header,
      toc: signed.toc,
      integrity: signed.integrity,
      manifest: { ...manifest, aml: manifestAml, generatedFields: manifestResult.generatedFields, sourcePath: manifestResult.sourcePath },
      detection,
      compiler: compiled.compiler,
      signing: signingInfo,
      entries: reread.entries.map((e) => ({ path: e.path, kind: e.kind, size: e.size, sha256: e.sha256 })),
      stats: {
        files: productionFiles.size,
        excluded: partitioned.excluded.length,
        modules: compiled.modules.length,
        resources: compiled.resources.length,
        originalBytes: validated.stats.bytes,
        packagedBytes: signed.buffer.length,
        durationMs: Date.now() - startedAt,
      },
    };
  } finally {
    // Workspace is disposable; artifacts live in the artifact store.
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/** @param {Array<{ path: string, reason: string }>} excluded */
function summariseExclusions(excluded) {
  /** @type {Record<string, number>} */
  const summary = {};
  for (const item of excluded) summary[item.reason] = (summary[item.reason] ?? 0) + 1;
  return summary;
}
