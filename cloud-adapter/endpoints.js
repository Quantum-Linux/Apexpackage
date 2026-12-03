/**
 * cloud-adapter/endpoints.js — APEX CLOUD endpoint contract.
 *
 * Everything below was verified against the deployed APEX CLOUD instance
 * (https://apex-cloud-0f5f.fly.dev) on 2026-12-03 with an APEX CLOUD API key
 * (X-API-Key). Two families exist:
 *
 * 1. PACKAGE API (deployed under /api/v1): a JavaScript Worker host. It uploads
 *    JS sources, bundles them with esbuild and installs the result into the
 *    Worker runtime. It cannot execute an `.apex` container (verified: the build
 *    rejects anything without `export default { fetch(request, env) }`, and
 *    artifact registration rejects non-JS bytes). APEX PACKAGE therefore keeps
 *    its `.apex` artifacts in APEX CLOUD R2 object storage and serves them
 *    through its own runtime adapter; the package API is reported, not misused.
 *
 * 2. R2 OBJECT STORAGE (deployed under /api/v1): used for the signed `.apex`
 *    artifact, the source archive and deployment metadata. Object routes take
 *    the bucket *id* (not its name); the adapter resolves name → id once.
 */

export const PACKAGE_API = Object.freeze({
  upload: '/api/v1/package/upload',
  build: '/api/v1/package/build',
  buildStatus: (/** @type {string} */ id) => `/api/v1/package/build/${encodeURIComponent(id)}`,
  artifacts: '/api/v1/package/artifacts',
  deploy: '/api/v1/package/deploy',
  package: (/** @type {string} */ id) => `/api/v1/package/${encodeURIComponent(id)}`,
  runtime: (/** @type {string} */ id) => `/api/v1/runtime/${encodeURIComponent(id)}`,
});

export const CLOUD_V1 = Object.freeze({
  health: '/api/v1/health',
  login: '/api/v1/auth/login',
  me: '/api/v1/auth/me',
  buckets: '/api/v1/cloud/r2/buckets',
  objects: (/** @type {string} */ bucketId) => `/api/v1/cloud/r2/buckets/${encodeURIComponent(bucketId)}/objects`,
  objectList: (/** @type {string} */ bucketId, /** @type {string} */ prefix = '') =>
    `/api/v1/cloud/r2/buckets/${encodeURIComponent(bucketId)}/objects?prefix=${encodeURIComponent(prefix)}`,
  download: (/** @type {string} */ bucketId) => `/api/v1/cloud/r2/buckets/${encodeURIComponent(bucketId)}/download`,
  database: '/api/v1/databases',
});
