# APEX CLOUD integration

APEX CLOUD is the **only** storage and deployment target. APEX PACKAGE does not
fall back to Firebase, AWS, Cloudflare R2 directly, or any other provider: when
APEX CLOUD cannot accept an artifact, the package stays in the local artifact
store and the cloud attempt is recorded as failed on the package record and in
the build log.

## What the live deployment actually exposes

Re-verified against `https://apex-cloud-0f5f.fly.dev` (APEX CLOUD, service
`apex-database` 1.0.0) on 2026-12-03 with an APEX CLOUD API key:

| Endpoint | Method | Verified result |
| --- | --- | --- |
| `/api/v1/health` | GET | 200 `{ok:true, service:"apex-database", version:"1.0.0"}` |
| `/api/v1/auth/me` | GET | 200 with `X-API-Key`, 401 with `Authorization: Bearer <key>` |
| `/api/v1/auth/login` | POST | 200 `{token}` for email/password |
| `/api/v1/cloud/r2/buckets` | GET | 200 `{buckets:[{id, name, objects, bytes}]}` |
| `/api/v1/cloud/r2/buckets` | POST | 200 `{bucket:{id, name}}` (409 when it exists) |
| `/api/v1/cloud/r2/buckets/:id/objects` | PUT | 200 `{object:{key, size, etag}}` for `{key, content, encoding:"base64", contentType}` |
| `/api/v1/cloud/r2/buckets/:id/objects?prefix=` | GET | 200 object listing |
| `/api/v1/cloud/r2/buckets/:id/download?key=` | GET | 200 raw bytes, 400 "Bucket not found" for a wrong id |
| `/api/v1/package/upload`, `/build`, `/artifacts`, `/deploy`, `/package/:id`, `/api/v1/runtime/:id` | – | deployed, but a **JavaScript Worker host only** |

Two details the adapter had to be corrected for:

1. **Object routes take the bucket id, not the bucket name.** `…/buckets/apex-packages/objects`
   answers `404 Not found`; `…/buckets/<uuid>/objects` works. The adapter resolves
   name → id once per process (and creates the bucket when missing).
2. **`/api/v1/package/*` is an esbuild + Worker runtime**, not an `.apex` host.
   `POST /api/v1/package/build` rejects anything that is not
   `export default { fetch(request, env) }` with `422`, and
   `POST /api/v1/package/artifacts` rejects non-JavaScript bytes with `400`.
   A signed `.apex` container therefore cannot be executed there.

## Authentication

The deployed REST API accepts the APEX CLOUD **API key** in `X-API-Key`
(`Authorization: Bearer` is for the login token, not for API keys).

```bash
APEX_PACKAGE_KEY=…            # preferred: APEX CLOUD → API keys
APEX_CLOUD_TOKEN=…            # alternative: bearer token from /api/v1/auth/login
APEX_CLOUD_EMAIL=… APEX_CLOUD_PASSWORD=…   # or let the adapter log in
```

With none of these set the adapter runs in `storageMode: "none"` and every build
is marked `cloudSync: { ok: false }` with the reason — it never pretends.

## Adapter behaviour

`cloud-adapter/index.js` → `ApexCloudAdapter`:

1. `probe()` (cached 60 s, `?force=1` bypasses) checks health, authenticates,
   probes `/api/v1/package/build` with an empty body (400/422 = deployed,
   401/403 = protected, 404 = absent) and resolves the R2 bucket. Results are
   exposed at `GET /api/system/capabilities`.
2. Storage selection:
   - R2 available → `PUT /api/v1/cloud/r2/buckets/<id>/objects` with
     `{key, content:<base64>, encoding:"base64", contentType}` (falls back to
     `data`/`value` body shapes if a deployment rejects the first), plus a
     `.metadata.ajson` sidecar and `deployments/<appId>/current.ajson`;
   - otherwise local-only, reported as `packages.cloud.provider = "local"` with
     the reason.
3. Retries: up to `APEX_CLOUD_RETRIES` with exponential backoff on 5xx/429 and
   network errors. 4xx are not retried. Timeouts: `APEX_CLOUD_TIMEOUT_MS`.
4. Error taxonomy: `ENDPOINT_NOT_DEPLOYED` (404), `CLOUD_UNAUTHORIZED`
   (401/403), `CLOUD_REQUEST_FAILED`, `CLOUD_TIMEOUT`, `CLOUD_NETWORK`,
   `CLOUD_BUCKET_UNAVAILABLE`.

## Artifact layout in APEX CLOUD

```
<bucket>/                         bucket "apex-packages" (resolved by id)
  sources/<projectId>/<uploadId>/<filename>.zip      original upload (audit/rebuild)
  packages/<appId>/<packageId>.apex                  signed application package
  packages/<appId>/<packageId>.metadata.ajson        metadata sidecar
  deployments/<appId>/current.ajson                  active deployment record
  metadata/<packageId>.ajson                         package metadata mirror
```

Download URLs are APEX CLOUD R2 download links with the object key, e.g.
`https://apex-cloud-0f5f.fly.dev/api/v1/cloud/r2/buckets/<bucketId>/download?key=packages%2Fcom.example.app%2Fpkg.apex`
(requires the API key; APEX PACKAGE never hands that URL to unauthenticated
callers).

## Deployments

R2 mode (the only available mode today): the deployment record is published to
APEX CLOUD and the serving URL is this service's authorized runtime route — a
real, working endpoint: `<APEX_PUBLIC_URL>/runtime/<appId>[?token=…]`.
The deployment record reports `provider: "r2-metadata"` and the
`cloudRuntimeUrl` of the published metadata object, so the split is explicit.

## Running the `.apex` container inside APEX CLOUD

Not implemented by APEX CLOUD today, and APEX PACKAGE does not pretend
otherwise. To host `.apex` natively the deployment needs one of:

```
POST /api/package/artifacts  {packageId, appId, content(base64), contentType:"application/vnd.apex.package"}
                             → 201 {artifactId, url, digest}
POST /api/package/deploy     {appId, packageId, access}  → 201 {deploymentId, url}
GET  /api/runtime/:id                                    → runtime metadata document
GET  /api/runtime/:id/package                            → the .apex bytes, signed
```

The runtime must load the container the way `runtime-adapter/` and `sdk/APEX.js`
do (verify integrity + Ed25519 signature before evaluating anything). Until then
the adapter stores and serves the container itself and reports
`packageApiState: "js-workers-only"`.

## Using a different APEX CLOUD instance

```bash
APEX_CLOUD_URL=https://apex-cloud.example.com \
APEX_PACKAGE_KEY=… \
node bin/apex-package.js cloud      # prints the capability report
```

The URL is configurable; the provider is not.
