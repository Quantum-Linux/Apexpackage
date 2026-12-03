/**
 * tests/helpers.js — shared test environment.
 *
 * Each test gets an isolated data/artifact/work directory and its own signing
 * key, so tests never touch a developer's real artifacts or keys.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/index.js';
import { generateSigningKey, trustedKeysFromDir } from '../signing/keys.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {{ cloudUrl?: string, cloudToken?: string, withPackageApi?: boolean }} [opts]
 */
export function makeTestEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-test-'));
  const keysDir = path.join(dir, 'keys');
  generateSigningKey(keysDir, { overwrite: true });
  const config = loadConfig({
    NODE_ENV: 'test',
    APEX_DATA_DIR: path.join(dir, 'data'),
    APEX_ARTIFACT_DIR: path.join(dir, 'artifacts'),
    APEX_WORK_DIR: path.join(dir, 'work'),
    APEX_KEYS_DIR: keysDir,
    APEX_CLOUD_URL: opts.cloudUrl ?? 'http://127.0.0.1:9',
    APEX_CLOUD_TOKEN: opts.cloudToken ?? '',
    APEX_CLOUD_RETRIES: '0',
    APEX_CLOUD_TIMEOUT_MS: '3000',
    APEX_JWT_SECRET: 'test-secret-do-not-use-in-production',
    APEX_MAX_BUILD_MS: '60000',
    APEX_SIGNING_KEY_ID: 'test-key',
    APEX_PUBLIC_URL: 'http://127.0.0.1:0',
  });
  // Trust store: the configured key id and the fingerprint-derived id must both
  // resolve to this test key.
  const publicKeyPem = fs.readFileSync(path.join(keysDir, 'signing-key.pub.pem'), 'utf8');
  const trustedKeys = { [config.signing.keyId]: publicKeyPem, ...trustedKeysFromDir(keysDir) };

  return {
    dir,
    keysDir,
    config,
    trustedKeys,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** @returns {Buffer} the sample project archive */
export function sampleZip() {
  return fs.readFileSync(path.join(ROOT, 'examples/sample-app.zip'));
}

/**
 * Wait until a build reaches a terminal state.
 * @param {import('../api/service.js').ApexPackageService} service
 * @param {string} buildId
 * @param {string} userId
 * @param {number} [timeoutMs]
 */
export async function waitForBuild(service, buildId, userId, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const build = service.getBuild(buildId, userId);
    if (['completed', 'failed', 'cancelled'].includes(build.status)) return build;
    await sleep(100);
  }
  const build = service.getBuild(buildId, userId);
  throw new Error(`Build ${buildId} did not finish within ${timeoutMs}ms (status ${build.status})`);
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start an HTTP server for an app context on an ephemeral port and point the
 * config's public URL at it (deployment URLs are built from it).
 * @param {{ config: any, cloud: any }} env
 */
export async function startTestServer(env) {
  const { createApp, createServer } = await import('../api/server.js');
  const ctx = await createApp({ config: env.config, cloud: env.cloud, logger: () => {} });
  const server = createServer(ctx);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  ctx.config.server.publicUrl = url;
  return {
    ctx,
    url,
    async close() {
      ctx.engine.stop();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}
