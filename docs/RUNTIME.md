# APEX Runtime integration

The runtime adapter in `runtime-adapter/` is the executable reference host for
`.apex` packages. The native APEX Runtime implements the same protocol.

## Protocol

1. **Metadata** — `GET /api/runtime/<appId>` (or `/runtime/<appId>`) returns the
   app id, version, package id, entry, runtime version, digest, signature
   metadata and `packageUrl`.
2. **Fetch** — `GET /runtime/<appId>/package` (or the cloud's authorized
   endpoint) returns the `.apex` bytes with `x-apex-package-id` and
   `x-apex-package-digest`.
3. **Verify** — integrity (per-entry SHA-256 + root) and Ed25519 signature; the
   key must be in the runtime trust store unless the host explicitly allows
   unsigned packages.
4. **Compatibility** — `header.runtimeVersion` major must match the host's
   runtime major; `.dev`/`.alib`/`.awasm`-only packages are rejected by the JS
   host with `RUNTIME_MODULE_UNSUPPORTED` (they belong to the native runtime).
5. **Resolve** — modules (`*.ajs`, `*.ats`) are resolved from the TOC; `require`
   accepts `apex:<packaged path>` (as linked at build time) and package-relative
   paths; `*.ajson` resources can be required and yield their data payload.
6. **Execute** — the entry module runs in a `vm` context. If it exports `run()`
   (or is a function), that is called with `args`; the return value is
   serialised and returned with captured `console` output.
7. **Capabilities** — `__apex.has(cap)` reports a granted capability;
   `__apex.fetch` throws unless `network.fetch` is declared in the manifest *and*
   granted by the host.

## Node example

```js
import { loadApexApp, executeApexApp } from './runtime-adapter/index.js';
import { trustedKeysFromDir } from './signing/keys.js';

const app = await loadApexApp({
  url: 'https://packages.example.com/runtime/com.apexend.sample/package?token=…',
  trustedKeys: trustedKeysFromDir('config/keys'),
});

console.log(app.verification);
// { integrity: true, signature: { valid: true, trusted: true, keyId: 'apex-…' },
//   compatible: true, trusted: true }

const result = executeApexApp(app, { args: { name: 'APEXEND' }, timeoutMs: 3000 });
if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
console.log(result.result, result.logs);
```

## Package-local API (`__apex`)

| Member | Purpose |
| --- | --- |
| `runtime.version` / `runtime.type` | host identity |
| `app` | `{id,name,version}` from the package header |
| `capabilities` | granted capability list |
| `has(cap)` | capability check |
| `readResource(path)` / `readResourceBytes(path)` | read packaged resources |
| `listResources()` | packaged resource paths |
| `loadModule(path)` | resolve another packaged module |
| `fetch(url, init)` | capability-gated fetch |
| `log(...)` | captured console output |

## Deployment access

| `deployment.access` | Requirement |
| --- | --- |
| `public` | none |
| `authenticated` | valid APEX PACKAGE bearer token / API key |
| `private` | runtime token (`?token=`, 30 days, scoped to the app/packaged id) or owner authentication |

Tokens are HMAC-signed (`typ: "apex-runtime-access"`, `appId`, `packageId`) and
verified against `APEX_JWT_SECRET`; a token for app A cannot read app B.

## Browser / client host: APEX.js

[`sdk/APEX.js`](../sdk/APEX.js) implements this protocol in the browser, so nothing
has to be ported by hand:

```js
import APEX from './sdk/APEX.js';

const app = await APEX.load(`${base}/runtime/${appId}`, {
  token,
  trustedKeys: { 'apex-e3cab78d940c1a9e': publicKeyPem },
});
console.log(app.info, app.verification);
const out = await app.run({ args: { name: 'browser' }, grant: ['storage.read'] });
```

`APEX.load` accepts a URL (fetched with `Accept: application/vnd.apex.package`), an
`ArrayBuffer`/`Uint8Array`, or `APEX.inspect(bytes)` for structural inspection.
Verification uses `crypto.subtle` (SHA-256 + Ed25519, with a `node:crypto`
fallback for hosts whose WebCrypto lacks Ed25519) and runs **before** any module
source is evaluated. Capability gating is an API gate inside the host, not an OS
sandbox: run untrusted packages in a worker/iframe or the native runtime.

## Compatibility failures

| Code | Meaning |
| --- | --- |
| `RUNTIME_FETCH_FAILED` | package endpoint unreachable / non-200 |
| `PACKAGE_INTEGRITY` | entry digest or integrity root mismatch |
| `RUNTIME_SIGNATURE_INVALID` | signature missing/invalid and not allowed |
| `RUNTIME_UNTRUSTED_KEY` | signed by a key absent from the trust store |
| `RUNTIME_INCOMPATIBLE` | runtime major version mismatch |
| `RUNTIME_MODULE_UNSUPPORTED` | entry is DEX/native/wasm; needs the native runtime |
| `RUNTIME_ENTRY_MISSING` | manifest entry not in the module table |
| `RUNTIME_CAPABILITY_DENIED` | module used a capability it was not granted |
| `RUNTIME_TIMEOUT` | execution exceeded `timeoutMs` |
| `RUNTIME_MODULE_NOT_FOUND` | `require` target not packaged |
