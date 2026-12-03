/**
 * build-engine/local-build.js — run the full build pipeline in-process.
 *
 * Used by the CLI (`apex-package build`) and the test suite: same pipeline as
 * the worker, without the queue/HTTP layer. The API server always builds
 * through the isolated worker (build-engine/engine.js) — this path exists for
 * offline packaging and CI.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBuildPipeline } from './pipeline.js';
import { resolveLimits } from './limits.js';

/**
 * @param {{
 *   zipPath: string,
 *   output?: string|null,
 *   config: import('../config/index.js').ApexConfig,
 *   log?: (line: string) => void,
 *   appInfo?: Record<string, any>,
 *   buildId?: string,
 * }} input
 */
export async function buildLocal(input) {
  const buildId = input.buildId ?? `local_${Date.now().toString(36)}`;
  const workDir = path.join(os.tmpdir(), 'apex-local-builds');
  const artifactDir = path.join(input.config.server.artifactDir, 'local');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  const log = input.log ?? (() => {});

  const result = await runBuildPipeline({
    buildId,
    projectId: `local_${buildId}`,
    uploadPath: path.resolve(input.zipPath),
    workDir,
    artifactDir,
    limits: resolveLimits(input.config.limits),
    signing: {
      privateKeyPem: input.config.signing.privateKeyPem,
      keysDir: input.config.signing.keysDir,
      keyId: input.config.signing.keyId,
    },
    appInfo: input.appInfo ?? {},
    onProgress: (state, detail) => log(`[${state}] ${detail ?? ''}`),
    log,
  });

  let artifactPath = result.artifactPath;
  if (input.output) {
    const destination = path.resolve(input.output);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(result.artifactPath, destination);
    if (result.sourceBundlePath && fs.existsSync(result.sourceBundlePath)) {
      fs.copyFileSync(result.sourceBundlePath, path.join(path.dirname(destination), 'source-bundle.json'));
    }
    artifactPath = destination;
  }
  return { ...result, artifactPath };
}
