/**
 * tests/cloud-adapter.test.js — APEX CLOUD adapter against the verified v1 API
 * (API-key auth + R2 object storage) and against a deployment that also exposes
 * the JavaScript Worker package API.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockCloud } from './mock-cloud.js';
import { ApexCloudAdapter } from '../cloud-adapter/index.js';
import { CloudError } from '../cloud-adapter/client.js';
import { CLOUD_V1, PACKAGE_API } from '../cloud-adapter/endpoints.js';

test('probe reports the real apex-cloud situation: no package API, R2 storage', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', retries: 0 });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.health, true);
    assert.equal(caps.authenticated, true);
    assert.equal(caps.authMethod, 'api-key');
    assert.equal(caps.packageApi, false);
    assert.equal(caps.packageApiState, 'absent');
    assert.equal(caps.r2, true);
    assert.deepEqual(caps.bucket, { name: 'apex-packages', id: cloud.bucketId });
    assert.equal(caps.storageMode, 'r2');
    assert.ok(caps.notes.some((n) => /does not expose \/api\/v1\/package/.test(n)));
    assert.ok(caps.endpoints.some((e) => e.endpoint === CLOUD_V1.health && e.status === 200));
    assert.ok(caps.endpoints.some((e) => e.endpoint === PACKAGE_API.build && e.method === 'POST' && e.status === 404));
  } finally {
    await cloud.close();
  }
});

test('artifact upload is stored in APEX CLOUD R2 objects and is downloadable', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', retries: 0 });
    const artifact = Buffer.from('APEXPKG\0fake-package-bytes');
    const result = await adapter.uploadArtifact({
      appId: 'com.example.demo',
      packageId: 'com-example-demo-1.0.0-abc123',
      buffer: artifact,
      metadata: { appId: 'com.example.demo', version: '1.0.0' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'r2');
    assert.equal(result.key, 'packages/com.example.demo/com-example-demo-1.0.0-abc123.apex');
    const stored = cloud.object(result.key);
    assert.ok(stored, 'artifact must be stored in the R2 bucket');
    assert.deepEqual(stored, artifact);
    assert.match(result.url, /\/api\/v1\/cloud\/r2\/buckets\/bkt_apex-packages\/download\?key=/);

    const fetched = await adapter.getObject(result.key);
    assert.deepEqual(fetched, artifact);

    // Metadata sidecar is written too.
    assert.ok(cloud.object('packages/com.example.demo/com-example-demo-1.0.0-abc123.metadata.ajson'));
    const listed = await adapter.listObjects('packages/com.example.demo/');
    assert.equal(listed.objects.length, 2);
  } finally {
    await cloud.close();
  }
});

test('deployment records metadata in R2 and serves through the APEX PACKAGE runtime', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', retries: 0 });
    const deployment = await adapter.createDeployment({
      appId: 'com.example.demo',
      packageId: 'pkg-1',
      access: 'private',
      runtimeUrl: 'https://packages.example.com/runtime/com.example.demo',
      metadata: { digest: 'sha256:abc' },
    });
    assert.equal(deployment.ok, true);
    assert.equal(deployment.provider, 'r2-metadata');
    assert.equal(deployment.url, 'https://packages.example.com/runtime/com.example.demo');
    const stored = cloud.object('deployments/com.example.demo/current.ajson');
    assert.ok(stored);
    assert.equal(JSON.parse(stored.toString()).packageId, 'pkg-1');

    const runtime = await adapter.getRuntimePackage('com.example.demo');
    assert.equal(runtime.ok, true);
    assert.equal(runtime.body.packageId, 'pkg-1');
  } finally {
    await cloud.close();
  }
});

test('a deployed Worker package API is reported, not misused for .apex artifacts', async () => {
  const cloud = await startMockCloud({ withPackageApi: true });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', retries: 0 });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.cloudPackageApi, true);
    assert.equal(caps.packageApi, false);
    assert.equal(caps.packageApiState, 'js-workers-only');
    assert.equal(caps.storageMode, 'r2');
    assert.ok(caps.notes.some((n) => /JavaScript Workers/.test(n)));

    const artifact = Buffer.from('APEXPACK');
    const result = await adapter.uploadArtifact({ appId: 'com.example.demo', packageId: 'pkg-api', buffer: artifact, metadata: { v: 1 } });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'r2');
    assert.ok(cloud.object('packages/com.example.demo/pkg-api.apex').equals(artifact));
    // The Worker host is probed once, never asked to run the container.
    assert.ok(!cloud.requests().some((r) => r.method === 'POST' && r.path === '/api/v1/package/artifacts'));
  } finally {
    await cloud.close();
  }
});

test('adapter authenticates with an APEX CLOUD API key via X-API-Key', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    /** @type {Array<Record<string, string>>} */
    const seen = [];
    const adapter = new ApexCloudAdapter({
      baseUrl: cloud.url,
      apiKey: 'mock-cloud-token',
      retries: 0,
      fetchImpl: (url, init) => {
        seen.push(/** @type {any} */ (init)?.headers ?? {});
        return fetch(url, init);
      },
    });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.authenticated, true);
    assert.equal(caps.authMethod, 'api-key');
    assert.equal(adapter.client.tokenSource, 'api-key');
    assert.equal(caps.r2, true);
    assert.ok(seen.length > 0);
    assert.equal(seen[0]['x-api-key'], 'mock-cloud-token');
    assert.equal(seen[0].authorization, undefined);
  } finally {
    await cloud.close();
  }
});

test('adapter authenticates with email/password when no key is configured', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, email: 'dev@apexend.dev', password: 'secret-password', retries: 0 });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.authenticated, true);
    assert.equal(adapter.client.tokenSource, 'login');
    assert.equal(caps.r2, true);
  } finally {
    await cloud.close();
  }
});

test('the adapter creates the artifact bucket when it does not exist yet', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', bucket: 'apex-artifacts', retries: 0 });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.r2, true);
    assert.equal(caps.bucket?.name, 'apex-artifacts');
    assert.equal(caps.bucket?.id, 'bkt_apex-artifacts');
    const upload = await adapter.uploadArtifact({ appId: 'a.b', packageId: 'p', buffer: Buffer.from('x'), metadata: {} });
    assert.equal(upload.ok, true);
    assert.ok(cloud.objects.get('bkt_apex-artifacts/packages/a.b/p.apex'), 'written to the created bucket');
  } finally {
    await cloud.close();
  }
});

test('without credentials the adapter reports local-only mode instead of pretending', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, retries: 0 });
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.health, true);
    assert.equal(caps.authenticated, false);
    assert.equal(caps.r2, false);
    assert.equal(caps.storageMode, 'none');
    assert.ok(caps.notes.some((n) => /No APEX CLOUD credentials/.test(n)));

    const upload = await adapter.uploadArtifact({ appId: 'a.b', packageId: 'p', buffer: Buffer.from('x'), metadata: {} });
    assert.equal(upload.ok, false);
    assert.equal(upload.provider, 'local');
    assert.ok(upload.reason);
  } finally {
    await cloud.close();
  }
});

test('missing endpoints surface as ENDPOINT_NOT_DEPLOYED, not as a generic failure', async () => {
  const cloud = await startMockCloud({ withPackageApi: false });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'mock-cloud-token', retries: 0 });
    await assert.rejects(
      () => adapter.client.requestRaw('GET', PACKAGE_API.package('nope')),
      (err) => err instanceof CloudError && err.code === 'ENDPOINT_NOT_DEPLOYED' && err.status === 404
    );
    // The request log records the probe so operators can audit what was tried.
    assert.ok(adapter.client.requestLog.length >= 1);
  } finally {
    await cloud.close();
  }
});

test('unauthorized cloud requests are rejected with a clear code', async () => {
  const cloud = await startMockCloud({ withPackageApi: false, token: 'right-token' });
  try {
    const adapter = new ApexCloudAdapter({ baseUrl: cloud.url, apiKey: 'wrong-key', retries: 0 });
    await assert.rejects(
      () => adapter.client.requestRaw('GET', CLOUD_V1.buckets),
      (err) => err.code === 'CLOUD_UNAUTHORIZED'
    );
    const caps = await adapter.probe({ force: true });
    assert.equal(caps.r2, false);
    assert.equal(caps.storageMode, 'none');
  } finally {
    await cloud.close();
  }
});
