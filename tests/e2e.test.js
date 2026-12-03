/**
 * tests/e2e.test.js — proves the required chain:
 *
 *   ZIP upload → automatic build → .apex artifact → APEX CLOUD storage
 *   → deployment endpoint → APEX Runtime execution
 *
 * Uses the mock APEX CLOUD in package-API mode, asserting that the upload,
 * artifact and deployment calls actually reached the cloud.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTestEnv, sampleZip, startTestServer, waitForBuild } from './helpers.js';
import { startMockCloud } from './mock-cloud.js';
import { ApexCloudAdapter } from '../cloud-adapter/index.js';
import { loadApexApp, executeApexApp } from '../runtime-adapter/index.js';
import { readApexPackage } from '../packager/apex-reader.js';
import { buildLocal } from '../build-engine/local-build.js';
import { ROOT } from './helpers.js';

test('E2E: sample ZIP → build → .apex → APEX CLOUD → deployment endpoint → runtime', async () => {
  const cloud = await startMockCloud({ withPackageApi: true });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'mock-cloud-token' });
  const server = await startTestServer({
    config: env.config,
    cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'mock-cloud-token' }),
  });

  try {
    // 1. user + upload
    const register = await fetch(`${server.url}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'e2e@apexend.dev', password: 'password123' }),
    }).then((r) => r.json());
    assert.ok(register.token);

    const form = new FormData();
    form.append('file', new Blob([sampleZip()], { type: 'application/zip' }), 'sample-app.zip');
    form.append('projectName', 'APEX Sample App');
    const uploadResponse = await fetch(`${server.url}/api/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${register.token}` },
      body: form,
    });
    assert.equal(uploadResponse.status, 201);
    const upload = await uploadResponse.json();
    assert.ok(upload.build?.id);

    // 2. automatic build
    const build = await waitForBuild(server.ctx.service, upload.build.id, register.user.id);
    assert.equal(build.status, 'completed', JSON.stringify(build.error));
    assert.equal(build.language, 'javascript');
    assert.ok(build.packageId);
    assert.ok(build.logs.some((l) => /compiled 2 module/.test(l.message)));
    assert.ok(build.logs.some((l) => /package verified/.test(l.message)));

    // 3. .apex artifact exists and verifies
    const artifact = fs.readFileSync(build.artifact.path);
    const pkg = readApexPackage(artifact, { trustedKeys: env.trustedKeys });
    assert.equal(pkg.verification.integrity, true);
    assert.equal(pkg.verification.signature.valid, true);
    assert.equal(pkg.header.entry, 'src/main.ajs');

    // 4. APEX CLOUD storage: the signed container lands in R2 objects.
    const storedBytes = cloud.object(`packages/com.apexend.sample/${build.packageId}.apex`);
    assert.ok(storedBytes && storedBytes.equals(artifact), 'stored artifact must be byte identical');
    assert.ok(cloud.object(`packages/com.apexend.sample/${build.packageId}.metadata.ajson`), 'metadata sidecar written');
    const paths = cloud.requests().map((r) => `${r.method} ${r.path}`);
    assert.ok(paths.includes(`PUT /api/v1/cloud/r2/buckets/${cloud.bucketId}/objects`));
    assert.ok(!paths.includes('POST /api/v1/package/artifacts'), 'the JS Worker host must not be fed an .apex container');

    // 5. deployment endpoint
    const packageRecord = server.ctx.store.get('packages', build.packageId);
    assert.equal(packageRecord.cloud.provider, 'r2');
    const deployment = server.ctx.store.find('deployments', (d) => d.packageId === build.packageId)[0];
    assert.ok(deployment.url);
    assert.equal(deployment.provider, 'r2-metadata');
    assert.match(deployment.url, /\/runtime\/com\.apexend\.sample$/);

    // 6. runtime loads from the deployment endpoint and executes. The sample
    //    manifest declares access=private, so the runtime token is required.
    const runtimeToken = deployment.runtimeToken;
    assert.ok(runtimeToken, 'private deployment must expose a runtime token');
    const metadataResponse = await fetch(`${server.url}/api/runtime/com.apexend.sample?token=${runtimeToken}`);
    assert.equal(metadataResponse.status, 200);
    const metadata = await metadataResponse.json();
    assert.equal(metadata.packageId, build.packageId);
    assert.equal(metadata.appId, 'com.apexend.sample');

    // Without the token the endpoint is closed.
    const unauthorized = await fetch(`${server.url}/api/runtime/com.apexend.sample`);
    assert.equal(unauthorized.status, 401);

    const app = await loadApexApp({
      url: `${server.url}/runtime/com.apexend.sample/package?token=${runtimeToken}`,
      trustedKeys: env.trustedKeys,
    });
    const run = executeApexApp(app, { args: { name: 'E2E' } });
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.equal(run.result.message, 'Hello, E2E! Welcome to APEXEND.');
    assert.deepEqual(run.result.theme, { background: '#05070d', primary: '#58a6ff' });
    assert.ok(run.result.resources.some((p) => p.endsWith('.AML')));
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('E2E: offline CLI build produces the same verified artifact structure', async () => {
  const env = makeTestEnv();
  try {
    const zipPath = path.join(env.dir, 'sample.zip');
    fs.writeFileSync(zipPath, sampleZip());
    const result = await buildLocal({ zipPath, config: env.config, output: path.join(env.dir, 'out.apex') });
    assert.ok(fs.existsSync(path.join(env.dir, 'out.apex')));
    const pkg = readApexPackage(fs.readFileSync(path.join(env.dir, 'out.apex')), { trustedKeys: env.trustedKeys });
    assert.equal(pkg.verification.signature.trusted, true);
    assert.equal(pkg.header.build.language, 'javascript');
    assert.equal(pkg.header.build.manifestSource, 'apex.manifest.json');
    assert.ok(pkg.header.build.excludedFiles >= 3);
    // Excluded development files are recorded, not shipped.
    assert.ok(!pkg.entries.some((e) => e.path.startsWith('tests/')));

    const docsExample = path.join(ROOT, 'examples/sample-app/src/main.js');
    assert.ok(fs.existsSync(docsExample), 'sample source stays in the repository');
  } finally {
    env.cleanup();
  }
});
