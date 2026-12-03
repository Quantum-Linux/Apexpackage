/**
 * tests/api.test.js — authentication, authorization, upload, build, package,
 * deployment and runtime endpoints over real HTTP.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTestEnv, sampleZip, startTestServer, waitForBuild } from './helpers.js';
import { startMockCloud } from './mock-cloud.js';
import { ApexCloudAdapter } from '../cloud-adapter/index.js';
import { readApexPackage } from '../packager/apex-reader.js';
import { loadApexApp, executeApexApp } from '../runtime-adapter/index.js';

/** @param {string} base @param {string} p @param {{ method?: string, token?: string, body?: any }} [opts] */
async function call(base, p, opts = {}) {
  /** @type {Record<string,string>} */
  const headers = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body;
  if (opts.body instanceof FormData) {
    body = opts.body;
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const response = await fetch(`${base}${p}`, { method: opts.method ?? 'GET', headers, body });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json, headers: response.headers };
}

/** @param {Buffer} buffer @param {string} name */
function zipForm(buffer, name = 'project.zip') {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/zip' }), name);
  return form;
}

test('API: full authenticated lifecycle from upload to runtime execution', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'cloud-token' });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'cloud-token' });
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'cloud-token' }) });
  try {
    // Unauthenticated access is refused.
    const anonymous = await call(server.url, '/api/packages');
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, 'AUTH_REQUIRED');

    // Registration + login.
    const register = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'dev@apexend.dev', password: 'password123' } });
    assert.equal(register.status, 201);
    assert.ok(register.body.token);
    const token = register.body.token;

    const duplicate = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'dev@apexend.dev', password: 'password123' } });
    assert.equal(duplicate.status, 409);

    const login = await call(server.url, '/api/auth/login', { method: 'POST', body: { email: 'dev@apexend.dev', password: 'wrong-password' } });
    assert.equal(login.status, 401);
    assert.equal(login.body.error.code, 'INVALID_CREDENTIALS');

    const me = await call(server.url, '/api/auth/me', { token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, 'dev@apexend.dev');

    // API key authentication works for the same identity.
    const key = await call(server.url, '/api/auth/api-keys', { method: 'POST', token, body: { name: 'ci' } });
    assert.equal(key.status, 201);
    assert.match(key.body.key, /^apex_pk_/);
    const meViaKey = await call(server.url, '/api/auth/me', { token: key.body.key });
    assert.equal(meViaKey.status, 200);

    // Upload triggers an automatic build.
    const upload = await call(server.url, '/api/uploads', { method: 'POST', token, body: zipForm(sampleZip(), 'sample-app.zip') });
    assert.equal(upload.status, 201, JSON.stringify(upload.body));
    assert.ok(upload.body.upload.id);
    assert.ok(upload.body.build.id);
    const buildId = upload.body.build.id;

    const build = await waitForBuild(server.ctx.service, buildId, me.body.user.id);
    assert.equal(build.status, 'completed', JSON.stringify(build.error));
    assert.equal(build.language, 'javascript');
    assert.ok(build.packageId);

    // Build logs endpoint.
    const logs = await call(server.url, `/api/builds/${buildId}/logs`, { token });
    assert.equal(logs.status, 200);
    assert.ok(logs.body.logs.length > 5);
    assert.ok(logs.body.logs.some((l) => /package verified/.test(l.message)));

    // Package metadata + download.
    const pkgId = build.packageId;
    const details = await call(server.url, `/api/packages/${pkgId}`, { token });
    assert.equal(details.status, 200);
    assert.equal(details.body.package.signed, true);
    assert.equal(details.body.package.entries.length, 7);
    assert.ok(details.body.package.cloud.provider, 'cloud provider recorded');

    const download = await fetch(`${server.url}/api/packages/${pkgId}/download`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/vnd.apx.package');
    const buffer = Buffer.from(await download.arrayBuffer());
    const pkg = readApexPackage(buffer, { trustedKeys: env.trustedKeys });
    assert.equal(pkg.verification.signature.valid, true);
    assert.equal(pkg.header.appId, 'com.apexend.sample');

    // Artifact reached APEX CLOUD R2 storage.
    assert.ok(cloud.storedArtifacts().length >= 1, 'artifact must be stored in APEX CLOUD');

    // Explicit deployment.
    const deploy = await call(server.url, `/api/packages/${pkgId}/deploy`, { method: 'POST', token, body: { access: 'public' } });
    assert.equal(deploy.status, 201);
    assert.equal(deploy.body.deployment.access, 'public');
    const runtimeUrl = deploy.body.deployment.localRuntimeUrl;

    // Runtime metadata + package + execution.
    const metadata = await call(server.url, `/api/runtime/${encodeURIComponent('com.apexend.sample')}`);
    assert.equal(metadata.status, 200);
    assert.equal(metadata.body.appId, 'com.apexend.sample');
    assert.ok(metadata.body.digest.startsWith('sha256:'));

    const packageResponse = await fetch(`${server.url}/runtime/${encodeURIComponent('com.apexend.sample')}/package`);
    assert.equal(packageResponse.status, 200);
    const packageBuffer = Buffer.from(await packageResponse.arrayBuffer());

    const bundleResponse = await fetch(`${server.url}/runtime/${encodeURIComponent('com.apexend.sample')}/source-bundle`);
    assert.equal(bundleResponse.status, 200);
    const bundleBuffer = Buffer.from(await bundleResponse.arrayBuffer());

    const app = await loadApexApp({ buffer: packageBuffer, trustedKeys: env.trustedKeys, sourceBundle: bundleBuffer });
    const run = executeApexApp(app, { args: { name: 'HTTP' } });
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.equal(run.result.message, 'Hello, HTTP! Welcome to APEXEND.');

    // Version listing.
    const versions = await call(server.url, '/api/apps/com.apexend.sample/versions', { token });
    assert.equal(versions.status, 200);
    assert.equal(versions.body.versions.length, 1);
    assert.equal(versions.body.latest.version, '1.2.0');

    // Deletion removes the package and its deployments.
    const deletion = await call(server.url, `/api/packages/${pkgId}`, { method: 'DELETE', token });
    assert.equal(deletion.status, 200);
    const missing = await call(server.url, `/api/packages/${pkgId}`, { token });
    assert.equal(missing.status, 404);
    assert.ok(runtimeUrl.startsWith('http://127.0.0.1'));
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('API: private packages require a runtime token', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'cloud-token' });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'cloud-token' });
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'cloud-token' }) });
  try {
    const register = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'private@apexend.dev', password: 'password123' } });
    const token = register.body.token;
    const upload = await call(server.url, '/api/uploads', { method: 'POST', token, body: zipForm(sampleZip()) });
    const build = await waitForBuild(server.ctx.service, upload.body.build.id, register.body.user.id);
    assert.equal(build.status, 'completed', JSON.stringify(build.error));

    // Manifest declares access=private.
    const denied = await call(server.url, `/api/runtime/${encodeURIComponent('com.apexend.sample')}`);
    assert.equal(denied.status, 401);
    assert.equal(denied.body.error.code, 'RUNTIME_ACCESS_DENIED');

    const deployment = server.ctx.store.find('deployments', (d) => d.packageId === build.packageId)[0];
    assert.ok(deployment.runtimeToken, 'private deployment issues a runtime token');

    const allowed = await call(server.url, `/api/runtime/${encodeURIComponent('com.apexend.sample')}?token=${deployment.runtimeToken}`);
    assert.equal(allowed.status, 200);

    const packageResponse = await fetch(`${server.url}/runtime/${encodeURIComponent('com.apexend.sample')}/package?token=${deployment.runtimeToken}`);
    assert.equal(packageResponse.status, 200);

    const wrongApp = await call(server.url, `/api/runtime/${encodeURIComponent('com.apexend.other')}?token=${deployment.runtimeToken}`);
    assert.equal(wrongApp.status, 404);
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('API: ownership is enforced between accounts', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'cloud-token' });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'cloud-token' });
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'cloud-token' }) });
  try {
    const alice = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'alice@apexend.dev', password: 'password123' } });
    const bob = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'bob@apexend.dev', password: 'password123' } });
    const upload = await call(server.url, '/api/uploads', { method: 'POST', token: alice.body.token, body: zipForm(sampleZip()) });
    const build = await waitForBuild(server.ctx.service, upload.body.build.id, alice.body.user.id);
    assert.equal(build.status, 'completed');

    const bobBuild = await call(server.url, `/api/builds/${build.id}`, { token: bob.body.token });
    assert.equal(bobBuild.status, 403);

    const bobPackage = await call(server.url, `/api/packages/${build.packageId}`, { token: bob.body.token });
    assert.equal(bobPackage.status, 403);

    const bobDownload = await call(server.url, `/api/packages/${build.packageId}/download`, { token: bob.body.token });
    assert.equal(bobDownload.status, 403);

    const bobDelete = await call(server.url, `/api/packages/${build.packageId}`, { method: 'DELETE', token: bob.body.token });
    assert.equal(bobDelete.status, 403);

    const bobCancel = await call(server.url, `/api/builds/${build.id}/cancel`, { method: 'POST', token: bob.body.token });
    assert.equal(bobCancel.status, 403);

    // Alice still owns everything.
    const alicePackage = await call(server.url, `/api/packages/${build.packageId}`, { token: alice.body.token });
    assert.equal(alicePackage.status, 200);
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('API: invalid archives are rejected before any build is queued', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'cloud-token' });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'cloud-token' });
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'cloud-token' }) });
  try {
    const register = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'bad@apexend.dev', password: 'password123' } });
    const token = register.body.token;

    const notZip = await call(server.url, '/api/uploads', { method: 'POST', token, body: zipForm(Buffer.from('this is not a zip archive'), 'bad.zip') });
    assert.equal(notZip.status, 400);
    assert.match(notZip.body.error.code, /ARCHIVE/);

    const traversal = await call(server.url, '/api/uploads', {
      method: 'POST',
      token,
      body: zipForm((await import('../formats/zip.js')).writeZip([{ name: '../evil.js', data: 'x' }]), 'evil.zip'),
    });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.error.code, 'ARCHIVE_PATH_TRAVERSAL');

    const missingFile = await call(server.url, '/api/uploads', { method: 'POST', token, body: new FormData() });
    assert.equal(missingFile.status, 400);
    assert.equal(missingFile.body.error.code, 'FILE_REQUIRED');

    const builds = await call(server.url, '/api/builds', { token });
    assert.equal(builds.body.builds.length, 0);
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('API: build cancellation is honoured', async () => {
  const env = makeTestEnv();
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: 'http://127.0.0.1:9', token: '' }) });
  try {
    const register = await call(server.url, '/api/auth/register', { method: 'POST', body: { email: 'cancel@apexend.dev', password: 'password123' } });
    const token = register.body.token;
    const upload = await call(server.url, '/api/uploads', { method: 'POST', token, body: zipForm(sampleZip()) });
    const buildId = upload.body.build.id;
    const cancel = await call(server.url, `/api/builds/${buildId}/cancel`, { method: 'POST', token, body: {} });
    assert.ok([200, 409].includes(cancel.status), `unexpected cancel status ${cancel.status}`);

    const build = await waitForBuild(server.ctx.service, buildId, register.body.user.id);
    assert.ok(['cancelled', 'completed'].includes(build.status));

    if (cancel.status === 200) {
      const again = await call(server.url, `/api/builds/${buildId}/cancel`, { method: 'POST', token, body: {} });
      assert.equal(again.status, 409);
    }
  } finally {
    await server.close();
    env.cleanup();
  }
});

test('API: system capabilities describe compilers, limits and cloud state', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'cloud-token' });
  const env = makeTestEnv({ cloudUrl: cloud.url, cloudToken: 'cloud-token' });
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: cloud.url, token: 'cloud-token' }) });
  try {
    const caps = await call(server.url, '/api/system/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.body.service, 'apex-package');
    assert.ok(caps.body.compilers.length >= 7);
    assert.equal(caps.body.cloud.packageApiState, 'absent');
    assert.equal(caps.body.cloud.storageMode, 'r2');
    assert.ok(caps.body.formats.packages.includes('.apx'));
    assert.equal(caps.body.limits.network, 'deny');

    const health = await call(server.url, '/api/system/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
  } finally {
    await server.close();
    await cloud.close();
    env.cleanup();
  }
});

test('API: the dashboard is served with real endpoints wired', async () => {
  const env = makeTestEnv();
  const server = await startTestServer({ config: env.config, cloud: new ApexCloudAdapter({ baseUrl: 'http://127.0.0.1:9', token: '' }) });
  try {
    const html = await fetch(`${server.url}/`);
    assert.equal(html.status, 200);
    const text = await html.text();
    assert.match(text, /APEX PACKAGE/);
    assert.ok(text.includes('/app.js'));

    const app = await fetch(`${server.url}/app.js`);
    assert.equal(app.status, 200);
    const script = await app.text();
    for (const endpoint of ['/api/uploads', '/api/builds', '/api/packages', '/api/auth/', '/api/system/capabilities']) {
      assert.ok(script.includes(endpoint), `dashboard must call ${endpoint}`);
    }
    assert.ok(!script.includes('localhost:'));

    const missing = await fetch(`${server.url}/../etc/passwd`);
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
    env.cleanup();
  }
});
