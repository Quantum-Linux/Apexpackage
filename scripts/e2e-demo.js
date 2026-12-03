#!/usr/bin/env node
/**
 * scripts/e2e-demo.js — end to end demonstration of the whole system:
 *
 *   ZIP upload → automatic build → .apex artifact → APEX CLOUD storage
 *   → deployment endpoint → APEX Runtime execution
 *
 * Runs against a local mock APEX CLOUD (tests/mock-cloud.js) so it can never
 * pretend to have reached a real deployment. Point APEX_CLOUD_URL at your own
 * APEX CLOUD and set APEX_CLOUD_TOKEN for a real one (see README).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { startMockCloud } from '../tests/mock-cloud.js';
import { loadConfig } from '../config/index.js';
import { createApp, createServer } from '../api/server.js';
import { ApexCloudAdapter } from '../cloud-adapter/index.js';
import { generateSigningKey } from '../signing/keys.js';
import { loadApexApp, executeApexApp } from '../runtime-adapter/index.js';
import { trustedKeysFromDir } from '../signing/keys.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  const cloudMock = await startMockCloud({ withPackageApi: false, token: 'demo-token' });
  console.log(`mock APEX CLOUD listening on ${cloudMock.url}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-e2e-'));
  const config = loadConfig({
    APEX_CLOUD_URL: cloudMock.url,
    APEX_CLOUD_TOKEN: 'demo-token',
    APEX_DATA_DIR: path.join(tmp, 'data'),
    APEX_ARTIFACT_DIR: path.join(tmp, 'artifacts'),
    APEX_WORK_DIR: path.join(tmp, 'builds'),
    APEX_KEYS_DIR: path.join(root, 'config/keys'),
    APEX_JWT_SECRET: 'demo-secret',
    APEX_MAX_BUILD_MS: '120000',
  });

  if (!fs.existsSync(path.join(config.signing.keysDir, 'signing-key.pem'))) {
    generateSigningKey(config.signing.keysDir, { overwrite: false });
    console.log('generated a signing key in config/keys/');
  }

  const ctx = await createApp({
    config,
    cloud: new ApexCloudAdapter({ baseUrl: cloudMock.url, token: 'demo-token' }),
  });
  const server = createServer(ctx);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const publicUrl = `http://127.0.0.1:${port}`;
  ctx.config.server.publicUrl = publicUrl;
  console.log(`APEX PACKAGE listening on ${publicUrl}`);

  const account = await ctx.auth.register('demo@apexend.dev', 'demo-password-1');
  console.log(`registered ${account.user.email}`);

  const zipPath = path.join(root, 'examples/sample-app.zip');
  if (!fs.existsSync(zipPath)) throw new Error('Run `node scripts/make-sample-zip.js` first');
  const upload = await ctx.service.uploadProject(account.user.id, {
    buffer: fs.readFileSync(zipPath),
    filename: 'sample-app.zip',
    projectName: 'APEX Sample App',
    autoBuild: true,
  });
  console.log(`upload ${upload.upload.id} → build ${upload.build.id}`);

  const build = await waitForBuild(ctx, upload.build.id, account.user.id);
  console.log(`build ${build.id}: ${build.status}${build.error ? ` (${build.error.code}: ${build.error.message})` : ''}`);
  if (build.status !== 'completed') {
    console.log(build.logs.slice(-40).map((l) => `  ${l.level}: ${l.message}`).join('\n'));
    throw new Error(`Build did not complete: ${build.error?.message}`);
  }
  console.log(`package ${build.packageId} → ${build.artifact.bytes} bytes, signed=${Boolean(build.signing)}`);
  const storedPackage = ctx.store.get('packages', build.packageId);
  console.log(`APEX CLOUD artifact storage: ${JSON.stringify(storedPackage?.cloud)}`);
  if (!storedPackage?.cloud?.uploadedAt) throw new Error('Artifact was not stored in APEX CLOUD');
  console.log(`deployment: ${build.deployment.url}`);

  const deployment = ctx.store.find('deployments', (d) => d.packageId === build.packageId)[0];
  const token = deployment?.runtimeToken;
  const metadata = await fetchJson(`${publicUrl}/api/runtime/${encodeURIComponent(build.package.appId)}${token ? `?token=${token}` : ''}`);
  console.log(`runtime metadata: ${JSON.stringify({ appId: metadata.appId, version: metadata.version, entry: metadata.entry, digest: metadata.digest })}`);

  const app = await loadApexApp({
    url: `${publicUrl}/runtime/${encodeURIComponent(build.package.appId)}/package${token ? `?token=${token}` : ''}`,
    trustedKeys: trustedKeysFromDir(config.signing.keysDir),
  });
  const run = executeApexApp(app, { args: { name: 'APEXEND' } });
  console.log(`runtime execution: ok=${run.ok}`);
  console.log(JSON.stringify(run.result ?? run.error, null, 2));
  console.log(`mock cloud stored artifacts: ${cloudMock.storedArtifacts().length}`);
  console.log(`mock cloud requests: ${cloudMock.requests().length}`);

  server.close();
  await cloudMock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nE2E OK: ZIP → build → .apex → APEX CLOUD → deployment endpoint → runtime execution');
}

/** @param {string} url */
async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

async function waitForBuild(ctx, buildId, userId) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const build = ctx.service.getBuild(buildId, userId);
    if (['completed', 'failed', 'cancelled'].includes(build.status)) return build;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Timed out waiting for the build');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
