/**
 * tests/mock-cloud.js — an APEX CLOUD stand-in for tests and the demo.
 *
 * It mirrors what the deployed APEX CLOUD instance actually does (verified
 * 2026-12-03):
 *   - X-API-Key authentication (a bearer token is also accepted)
 *   - R2 buckets addressed by id, objects uploaded as
 *     { key, content, encoding, contentType }
 *   - /api/v1/package/* as a JavaScript Worker host that only accepts
 *     `export default { fetch(request, env) }` sources
 *
 * withPackageApi: false → the Worker host routes are 404 (absent).
 * withPackageApi: true  → they answer exactly like the real service does for an
 *                         `.apex` artifact (422 / 400), which is what the
 *                         adapter must report instead of misusing.
 */
import http from 'node:http';

/** @param {{ withPackageApi?: boolean, token?: string }} [opts] */
export async function startMockCloud(opts = {}) {
  const withPackageApi = opts.withPackageApi === true;
  const token = opts.token ?? 'mock-cloud-token';
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  /** @type {Map<string, { id: string, name: string, createdAt: number, public: boolean }>} */
  const buckets = new Map([['apex-packages', { id: 'bkt_apex-packages', name: 'apex-packages', createdAt: Date.now(), public: false }]]);
  /** @type {Map<string, any>} */
  const builds = new Map();
  /** @type {Map<string, any>} */
  const packages = new Map();
  /** @type {Map<string, any>} */
  const deployments = new Map();
  /** @type {Array<{ method: string, path: string, status: number, at: string }>} */
  const requestLog = [];

  /** @param {http.IncomingMessage} req */
  const authorized = (req) => {
    const header = req.headers.authorization ?? '';
    const apiKey = req.headers['x-api-key'];
    return (typeof header === 'string' && header === `Bearer ${token}`) || apiKey === token;
  };

  /** @param {http.IncomingMessage} req */
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        try {
          resolve(raw.length ? JSON.parse(raw.toString('utf8')) : {});
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';
    /** @param {number} status @param {any} body */
    const send = (status, body) => {
      requestLog.push({ method, path: pathname, status, at: new Date().toISOString() });
      const payload = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length });
      res.end(payload);
    };
    const sendRaw = (status, buffer, contentType) => {
      requestLog.push({ method, path: pathname, status, at: new Date().toISOString() });
      res.writeHead(status, { 'content-type': contentType, 'content-length': buffer.length });
      res.end(buffer);
    };

    // ---- v1 API (real endpoints) ----
    if (method === 'GET' && pathname === '/api/v1/health') {
      return send(200, { ok: true, service: 'apex-database', version: '1.0.0-mock' });
    }
    if (method === 'POST' && pathname === '/api/v1/auth/login') {
      const body = await readBody(req);
      if (!body.email || !body.password) return send(400, { error: 'Email and password are required' });
      return send(200, { token, user: { id: 'cloud-user', email: body.email } });
    }
    if (method === 'GET' && pathname === '/api/v1/auth/me') {
      if (!authorized(req)) return send(401, { error: 'unauthorized' });
      return send(200, { user: { id: 'cloud-user', email: 'cloud@apexend.dev' } });
    }
    if (method === 'GET' && pathname === '/api/v1/cloud/r2/buckets') {
      if (!authorized(req)) return send(401, { error: 'unauthorized' });
      return send(200, {
        buckets: [...buckets.values()].map((b) => ({
          id: b.id,
          name: b.name,
          createdAt: b.createdAt,
          public: b.public,
          objects: [...objects.keys()].filter((k) => k.startsWith(`${b.id}/`)).length,
          bytes: [...objects.entries()].filter(([k]) => k.startsWith(`${b.id}/`)).reduce((n, [, v]) => n + v.length, 0),
        })),
      });
    }
    if (method === 'POST' && pathname === '/api/v1/cloud/r2/buckets') {
      if (!authorized(req)) return send(401, { error: 'unauthorized' });
      const body = await readBody(req);
      if (!body.name) return send(400, { error: 'Bucket name is required' });
      if (buckets.has(body.name)) return send(409, { error: 'Bucket already exists' });
      const bucket = { id: `bkt_${body.name}`, name: body.name, createdAt: Date.now(), public: false };
      buckets.set(body.name, bucket);
      return send(200, { bucket });
    }
    const bucketObjects = /^\/api\/v1\/cloud\/r2\/buckets\/([^/]+)\/objects$/.exec(pathname);
    if (bucketObjects) {
      if (!authorized(req)) return send(401, { error: 'unauthorized' });
      const bucketId = decodeURIComponent(bucketObjects[1]);
      const bucket = [...buckets.values()].find((b) => b.id === bucketId);
      if (!bucket) return send(400, { error: 'Bucket not found' });
      if (method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const list = [...objects.entries()]
          .filter(([k]) => k.startsWith(`${bucket.id}/${prefix}`))
          .map(([k, v]) => ({ key: k.slice(bucket.id.length + 1), size: v.length, uploadedAt: Date.now() }));
        return send(200, { objects: list, stats: { objects: list.length, bytes: list.reduce((n, o) => n + o.size, 0), lastUpload: Date.now() } });
      }
      if (method === 'PUT') {
        const body = await readBody(req);
        const key = body.key;
        const encoded = body.content ?? body.data ?? body.value ?? body.body;
        if (!key) return send(400, { error: 'key is required' });
        if (typeof encoded !== 'string') return send(400, { error: 'content is required' });
        if (body.encoding && body.encoding !== 'base64') return send(400, { error: 'unsupported encoding' });
        const buffer = Buffer.from(encoded, 'base64');
        objects.set(`${bucket.id}/${key}`, buffer);
        return send(200, {
          object: {
            key,
            size: buffer.length,
            contentType: body.contentType ?? 'application/octet-stream',
            etag: `etag-${buffer.length}`,
            uploadedAt: Date.now(),
            customMetadata: {},
          },
        });
      }
      return send(404, { error: 'Not found' });
    }
    const bucketDownload = /^\/api\/v1\/cloud\/r2\/buckets\/([^/]+)\/download$/.exec(pathname);
    if (bucketDownload && method === 'GET') {
      if (!authorized(req)) return send(401, { error: 'unauthorized' });
      const bucketId = decodeURIComponent(bucketDownload[1]);
      const bucket = [...buckets.values()].find((b) => b.id === bucketId);
      if (!bucket) return send(400, { error: 'Bucket not found' });
      const key = url.searchParams.get('key') ?? '';
      const object = objects.get(`${bucket.id}/${key}`);
      if (!object) return send(404, { error: 'Object not found' });
      return sendRaw(200, object, 'application/octet-stream');
    }

    // ---- /api/v1/package/*: the JavaScript Worker host ----
    if (pathname.startsWith('/api/v1/package/') || pathname.startsWith('/api/v1/runtime/')) {
      if (!withPackageApi) return send(404, { error: 'Not found' });
      if (!authorized(req)) return send(401, { error: 'unauthorized' });

      if (method === 'POST' && pathname === '/api/v1/package/upload') {
        const body = await readBody(req);
        if (!Array.isArray(body.files) || body.files.length === 0) return send(400, { error: 'files[] is required' });
        const id = `pkg_cloud_${packages.size + 1}`;
        const record = { id, name: body.name ?? 'package', entrypoint: body.entrypoint ?? 'index.js', files: body.files, status: 'uploaded', builds: 0, deployments: [] };
        packages.set(id, record);
        return send(200, { package: record, upload: { files: body.files.length } });
      }
      if (method === 'POST' && pathname === '/api/v1/package/build') {
        // The real service bundles with esbuild and rejects anything without a
        // fetch export — including an .apex container.
        const body = await readBody(req);
        if (!body.packageId) return send(400, { error: 'packageId is required' });
        const id = `bld_cloud_${builds.size + 1}`;
        const record = {
          id,
          packageId: body.packageId,
          status: 'failed',
          entrypoint: 'index.js',
          errors: [{ message: 'Default export must expose fetch(request, env) — e.g. `export default { async fetch(request) { return new Response("ok") } }`' }],
          warnings: [],
          outputs: [],
          logs: ['bundling index.js with esbuild', 'build failed: Default export must expose fetch(request, env)'],
        };
        builds.set(id, record);
        return send(422, { build: record, ok: false });
      }
      if (method === 'POST' && pathname === '/api/v1/package/artifacts') {
        const body = await readBody(req);
        if (!body.packageId || !body.content) return send(400, { error: 'packageId and content are required' });
        return send(400, { error: 'Artifact content is not JavaScript; this host only runs Worker bundles' });
      }
      if (method === 'POST' && pathname === '/api/v1/package/deploy') {
        const body = await readBody(req);
        if (!body.packageId) return send(400, { error: 'packageId is required' });
        const id = `dep_cloud_${deployments.size + 1}`;
        const record = { deploymentId: id, packageId: body.packageId, url: `${base}/api/v1/runtime/${body.packageId}` };
        deployments.set(id, record);
        return send(200, record);
      }
      const buildMatch = /^\/api\/v1\/package\/build\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && buildMatch) {
        const record = builds.get(decodeURIComponent(buildMatch[1]));
        if (!record) return send(404, { error: 'Build not found' });
        return send(200, { build: record });
      }
      const pkgMatch = /^\/api\/v1\/package\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && pkgMatch) {
        const record = packages.get(decodeURIComponent(pkgMatch[1]));
        if (!record) return send(404, { error: 'Package not found' });
        return send(200, { package: record });
      }
      const runtimeMatch = /^\/api\/v1\/runtime\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && runtimeMatch) {
        const appId = decodeURIComponent(runtimeMatch[1]);
        const record = [...packages.values()].find((p) => p.id === appId);
        if (!record) return send(404, { error: `Runtime not found for ${appId}: no package or worker uses that id` });
        return send(200, { runtime: { id: appId, packageId: record.id, status: 'not-built', routes: [], invocations: 0, errors: 0 } });
      }
    }

    return send(404, { error: 'Not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;

  return {
    url: base,
    token,
    bucketId: 'bkt_apex-packages',
    objects,
    buckets,
    builds,
    packages,
    deployments,
    requests: () => [...requestLog],
    /** @param {string} key */
    object: (key) => objects.get(`bkt_apex-packages/${key}`),
    storedArtifacts: () => [...objects.entries()].filter(([key]) => key.endsWith('.apex')).map(([key, buffer]) => ({ key, bytes: buffer.length })),
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}
