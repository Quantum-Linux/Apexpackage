# APEX PACKAGE

**Automatic compilation, packaging and deployment for the APEXEND ecosystem.**

APEX PACKAGE takes a project ZIP, detects what it is, compiles it, transforms the
supported formats into APEX formats, assembles a signed `.apx` application
package, stores it in **APEX CLOUD**, and returns a deployment endpoint that
**APEX Runtime** can load and execute. One upload, no per-project configuration.

```text
ZIP upload → validate → detect → manifest → compile → transform → .apx → sign
           → APEX CLOUD → deployment endpoint → APEX Runtime execution
```

It works like Gradle in the sense that matters: the *toolchain* produces the
bytecode and APEX PACKAGE owns the build graph, packaging, signing and
deployment stages — and refuses, with an actionable error, when a required
toolchain output is missing.

---

## Quick start

**One command** (Linux, macOS, Termux):

```bash
git clone https://github.com/Quantum-Linux/Apexpackage.git
cd Apexpackage
bash setup.sh --serve       # install, configure, sign, and start
# dashboard: http://localhost:8787/
```

`setup.sh` checks Node ≥ 20, installs dependencies, creates `.env`, generates
the Ed25519 signing key, creates the data directories, and (with `--serve`)
starts the dashboard. It is idempotent — safe to run again any time. Omit
`--serve` to only prepare the project.

**Windows** (or no bash): run `setup.cmd`, then `start.cmd` — or `npm install && node bin/apex-package.js setup && npm start`.

**Android / iOS**: run the server on a computer, in Docker, or on Fly.io, then
open the dashboard on the phone and add it to the home screen. The dashboard is
a web app (PWA): it installs with its own icon, opens full screen and keeps the
app shell cached. On Android you can also run the server itself in Termux
(see [docs/SETUP.md](docs/SETUP.md#8-termux-android)). iOS cannot run the Node
server locally; use the installed dashboard against a running server.

See [Run on each platform](docs/SETUP.md#run-on-each-platform).

Confirm the build pipeline with a sample:

```bash
node scripts/make-sample-zip.js
node bin/apex-package.js build examples/sample-app.zip --out /tmp/sample.apx
node bin/apex-package.js verify /tmp/sample.apx
node bin/apex-package.js runtime /tmp/sample.apx
```

Sign a project into a `.apx` and copy it straight to your Downloads folder:

```bash
node bin/apex-package.js sign examples/test-app.zip --out test.apx --download ~/Downloads
```

`sign` is `build` plus a copy step: it compiles, packages, signs and verifies,
then writes the package (and its source bundle) to the given directory. In the
dashboard, drop a project ZIP, watch the build and sign, then use **Download
.apx** and **Download source bundle** (or deploy it to the runtime).

### AI clients (MCP)

APEX PACKAGE speaks MCP at `POST /mcp`, so AI tools can upload a project ZIP,
build and sign it, download the `.apx` and its source bundle, and deploy it.
Set the API secret in `apex-menu` → API settings (option 9) or put it in `.env`
as `APEX_API_SECRET`; AI clients can also use a per-user API key. For stdio-only
clients run `node bin/apex-mcp.js`; `apex-package mcp` prints a ready config.
See [docs/API.md](docs/API.md#mcp-ai-clients).

Or run the prebuilt self-test package:

```bash
node bin/apex-package.js verify test.apx
node bin/apex-package.js runtime test.apx
```

`test.apx` is a small diagnostic app that returns a report with `"ok": true` only if module
linking, JSON config, resource packaging and the runtime sandbox all work.
Source lives in [`examples/test-app/`](examples/test-app/); rebuild it with
`node scripts/make-test-app.js`.

Full setup guide (local, Docker, Termux, environment, troubleshooting):
[docs/SETUP.md](docs/SETUP.md).

Create an account in the dashboard (or `node bin/apex-package.js users create you@example.com 'password123'`),
upload a ZIP, and watch the build run. The dashboard polls the real API: build
logs, package contents, download, deploy, versions, history.

Run the test suite (98 tests, including the full upload → build → cloud →
runtime chain):

```bash
npm test
node scripts/e2e-demo.js    # readable end-to-end walkthrough (mock APEX CLOUD)
```

### APEX CLOUD configuration

```ini
APEX_CLOUD_URL=https://apex-cloud-0f5f.fly.dev   # default
APEX_PACKAGE_KEY=…        # APEX CLOUD API key, sent as X-API-Key (preferred)
APEX_CLOUD_TOKEN=…        # or a Bearer token from /api/v1/auth/login
# or let APEX PACKAGE log in itself:
APEX_CLOUD_EMAIL=…
APEX_CLOUD_PASSWORD=…
APEX_CLOUD_BUCKET=apex-packages
```

APEX CLOUD is the only storage/deployment target; there is no Firebase/S3/Cloudflare
fallback. See [docs/CLOUD.md](docs/CLOUD.md) for the exact endpoint contract, what
the live deployment exposes today, and what it still needs.

---

## What is in the box

| Area | Path | Notes |
| --- | --- | --- |
| HTTP API + dashboard host | `api/` | dependency-free Node server, real routes |
| Developer dashboard | `dashboard/` | vanilla ES modules, every control hits the API |
| Build engine (queue, workers, states) | `build-engine/`, `workers/` | forked worker per build, timeouts, cancel |
| Language detection | `detector/` | evidence-based, 9 detectors |
| Compilers | `compiler/` | JS token compiler, TypeScript, DEX→`.dev`, wasm, native |
| Transformers | `transformer/` | XML→`.AML`, JSON→`.ajson`, CSS, HTML, assets |
| APEX formats | `formats/` | ZIP codec, AML, AJSON, `.dev`, `.awasm`, `.alib` |
| `.apx` container | `packager/` | writer + reader + integrity verification |
| APEX Manifest | `manifest/` | JSON Schema contract, evaluator, strict validator, generator; spec in [`manifest/APEX-MANIFEST.md`](manifest/APEX-MANIFEST.md) |
| APEX.js client runtime | `sdk/APEX.js` | dependency-free loader: parses, verifies and executes `.apx` in browsers/workers/Node |
| APEX Accounts client | `accounts/` | login/register/introspection/JWKS verification, wired into `api/auth.js` |
| Signing | `signing/` | Ed25519 keys, sign/verify, trust store |
| Security | `security/` | archive guard, secrets scanner, sanitizer, network guard, tokens |
| APEX CLOUD adapter | `cloud-adapter/` | capability probing, retries, R2 fallback |
| APEX Runtime adapter | `runtime-adapter/` | loader, signature/compat checks, capability sandbox |
| Storage | `storage/` | metadata store + content-addressed artifacts |
| Tests + fixtures | `tests/` | `node:test`, mock APEX CLOUD |
| Docs | `docs/` | architecture, formats, API, cloud, security, runtime |

## Supported projects — honestly

| Project | Pipeline | Status |
| --- | --- | --- |
| JavaScript (ESM/CJS) | `js-module` | **Compiles**: tokenised, comments stripped, conservative minification, relative modules linked, optional obfuscation → `.ajs` |
| TypeScript | `ts-module` | **Compiles** with the TypeScript compiler (`transpileModule`, type erasure) → `.ats`. Without `typescript` installed the build stops with an explicit error |
| HTML/CSS/JS sites | `web-static` | **Packages** documents/styles/scripts, rewrites local asset references, generates a boot module |
| WebAssembly | `wasm-module` | **Validates** sections → `.awasm` |
| Native `.so` | `native-lib` | **Analyses** ELF (arch/ABI/sections) → `.alib` |
| Android / Java / Kotlin **with prebuilt DEX/APK** | `android-dex`, `java-classes`, `kotlin-classes` | **Packages** DEX into validated `.dev` modules |
| Android/Java/Kotlin **source only** | — | **Refused** with the exact missing toolchain step (`./gradlew assembleDebug`) — APEX PACKAGE does not bundle a JDK/Android SDK/D8 |
| Unknown projects | — | Investigation stops with `UNSUPPORTED_PROJECT` and the evidence that was considered |

npm packages and Node built-ins are **not** bundled: an `import 'lodash'` fails the
build with `UNSUPPORTED_DEPENDENCY` instead of producing a package that breaks at
runtime. Pre-bundle those dependencies (e.g. esbuild) or vendor the source.

## APEX formats

| Source | APEX format | Transformation |
| --- | --- | --- |
| `.js` | `.ajs` | tokenised/minified CommonJS module + header + linked deps |
| `.ts` | `.ats` | TypeScript compiler output, types erased |
| `.json` | `.ajson` | canonical JSON + digest envelope, dev keys removed |
| `.xml` | `.AML` | parsed tree → canonical typed markup |
| `.wasm` | `.awasm` | validated sections + container |
| `.so` | `.alib` | ELF analysis + container |
| `.dex` / `.apk` | `.dev` | DEX validation, class index, container |
| everything | `.apx` | header + TOC + manifest + payload + integrity + signature |

Full normative specification: [docs/FORMATS.md](docs/FORMATS.md).

## Security model

- Uploads are validated before anything is extracted: path traversal, absolute
  paths, symlinks, duplicate entries, compression bombs, entry/size limits.
- Builds run in a **forked worker process** with a memory cap and a hard
  timeout; outbound network is blocked inside the worker by `security/network-guard.js`.
- Development files, `.env*`, lockfiles, maps, tests, `node_modules`, build
  output and key material are excluded from the package; the build log lists
  every exclusion and its reason.
- High-confidence secrets (private keys, cloud credentials) **fail the build**;
  the finding never echoes the secret.
- Packages are signed with Ed25519 over header + TOC + manifest + payload, with
  per-entry SHA-256 digests and an integrity root. Readers and the runtime
  verify both.
- Private packages are not public: `/runtime/<appId>` requires a signed runtime
  token (or owner authentication). Artifacts are never served as static files.
- Source protection is obfuscation, not unbreakable encryption — see
  [docs/SECURITY.md](docs/SECURITY.md), which states this plainly.
- **Endpoint-only packages.** A `.apx` does not ship the compiled module
  bodies. The build stores the compiled source bundle in the artifact store
  (and mirrors it to APEX CLOUD) and the `.apx` contains only thin endpoint
  stubs that reference that bundle by content hash, plus the frontend assets
  and manifest. Decompiling a `.apx` therefore recovers only endpoint
  references and the frontend — never the compiled modules or the original
  source. The APEX Runtime resolves each stub against the stored bundle at
  load time (locally from the co-located `source-bundle.json`, or remotely
  from the `/runtime/<appId>/source-bundle` endpoint).

## API (summary)

```
POST   /api/auth/register|login        GET /api/auth/me        POST|GET|DELETE /api/auth/api-keys
POST   /api/uploads                    POST /api/builds        GET /api/builds[/:id|/:id/logs]
POST   /api/builds/:id/cancel          GET /api/packages       GET /api/packages/:id
GET    /api/packages/:id/download      POST /api/packages/:id/deploy   DELETE /api/packages/:id
GET    /api/apps/:appId/versions       GET /api/deployments[/:id]
GET    /api/system/health|capabilities|cloud
GET    /api/runtime/:appId             GET /api/runtime/:appId/package
GET    /runtime/:appId                 GET /runtime/:appId/package
```

Proposed-contract aliases (`/api/package/upload`, `/api/package/build`,
`/api/package/build/:id`, `/api/package/:id`, `/api/package/deploy`) are wired to
the same handlers. Full reference: [docs/API.md](docs/API.md).

## Runtime

```js
import { loadApexApp, executeApexApp } from './runtime-adapter/index.js';

const app = await loadApexApp({
  url: 'https://your-package-host/runtime/com.apexend.sample/package?token=…',
  trustedKeys: trustedKeysFromDir('config/keys'),
});
const result = executeApexApp(app, { args: { name: 'APEXEND' } });
```

The runtime verifies integrity and signature, checks runtime compatibility,
resolves packaged modules, and runs the entry module inside a `vm` context with
only the granted capabilities. Details: [docs/RUNTIME.md](docs/RUNTIME.md).

## APEX.js — client runtime

[`sdk/APEX.js`](sdk/APEX.js) is the same loader for browsers, workers and Node:
one ES module, no dependencies, only Web standards (`crypto.subtle`, `fetch`).
It parses the container, verifies every digest and the Ed25519 signature, checks
the trust store and runtime compatibility, and only then evaluates package
modules.

```js
import APEX from './sdk/APEX.js';

const app = await APEX.load('https://host/runtime/com.apexend.sample?token=…', {
  trustedKeys: { 'apex-e3cab78d940c1a9e': '-----BEGIN PUBLIC KEY-----…' },
});
app.info;           // { appId, name, version, entry, packageId, signed, keyId, … }
app.verification;   // { integrity: true, signature: { valid, trusted, keyId } }
app.capabilities;   // ['storage.read']
await app.run({ args: { name: 'APEXEND' }, grant: ['storage.read'] });
// { ok: true, result: { message: 'Hello, APEXEND! …' }, logs, durationMs }
```

`APEX.verify(bytes)` verifies without running anything; `APEX.inspect(bytes)` is
structural only (never trust it). A tampered payload, a tampered manifest, an
untrusted key and a major runtime mismatch each throw an `ApexError` with a
specific code before any module code executes. `__apex.fetch` and other
capabilities are gated by the manifest **and** the host grant; this is an API
gate, not a browser sandbox — run untrusted packages in a worker/iframe or the
native runtime.

## APEX Manifest

The manifest contract is published as a real JSON Schema
([`manifest/apex-manifest.schema.json`](manifest/apex-manifest.schema.json),
draft 2020-12) and is enforced by the build gate, so the document and the code
cannot drift. Authored as `apex.manifest.json`, `apex.manifest.aml`/`.xml`, or
generated from the detected project (generated fields are reported).

```bash
# validate any manifest form without building
apex-package detect project.zip
```

Rules, capability list, targets and AML form:
[manifest/APEX-MANIFEST.md](manifest/APEX-MANIFEST.md). Structural issues surface
as `SCHEMA_*` codes, semantic ones as `INVALID_ID`, `UNKNOWN_CAPABILITY`,
`PERMISSION_NOT_DECLARED`, `UNSAFE_SECURITY_SETTING`, …

## APEX Accounts

APEX PACKAGE consumes APEX Accounts instead of inventing a second identity
store. Set `APEX_ACCOUNTS_URL` and bearer tokens the local secret cannot verify
are verified by APEX Accounts — by introspection (`GET /api/v1/auth/me`, the
endpoint that is actually deployed) or locally against a JWKS when
`APEX_ACCOUNTS_JWKS_URL` is configured. Verified identities are mirrored into the
local user table (`provider: "apex-accounts"`), so ownership of projects,
builds and packages stays stable.

```js
import { ApexAccounts } from './accounts/index.js';
const accounts = new ApexAccounts({ baseUrl: 'https://apex-cloud-0f5f.fly.dev' });
const session = await accounts.login('dev@example.com', 'correct horse battery staple');
await accounts.verify(session.token); // { valid, method: 'introspection'|'jwks', user, reason }
```

The verified endpoint surface (including what is still missing on the service:
JWKS, refresh, verify) is documented in
[accounts/APEX-ACCOUNTS.md](accounts/APEX-ACCOUNTS.md).

## Configuration

See [.env.example](.env.example). Highlights:

| Variable | Default | Purpose |
| --- | --- | --- |
| `APEX_CLOUD_URL` | `https://apex-cloud-0f5f.fly.dev` | APEX CLOUD base URL |
| `APEX_PACKAGE_KEY` | – | APEX CLOUD API key (X-API-Key), the documented machine credential |
| `APEX_CLOUD_TOKEN` | – | alternative bearer token from `/api/v1/auth/login` |
| `APEX_MAX_UPLOAD_BYTES` | 50 MiB | upload cap |
| `APEX_MAX_EXTRACTED_BYTES` | 200 MiB | extraction cap |
| `APEX_MAX_FILE_COUNT` | 20000 | entry cap |
| `APEX_MAX_BUILD_MS` | 300000 | build timeout |
| `APEX_MAX_BUILD_MEMORY_MB` | 512 | worker heap cap |
| `APEX_BUILD_NETWORK` | `deny` | network policy for builds |
| `APEX_JWT_SECRET` | dev default | session/runtime token secret |
| `APEX_ACCOUNTS_URL` | – | integrate APEX Accounts (identity service) |
| `APEX_ACCOUNTS_JWKS_URL` | – | verify APEX Accounts JWTs locally |
| `APEX_ACCOUNTS_AUDIENCE` / `_ISSUER` | – | JWT claim checks |
| `APEX_ACCOUNTS_TIMEOUT_MS` / `_CACHE_TTL_MS` | 10000 / 15000 | accounts call timeout, verification cache |
| `APEX_SIGNING_KEY` / `APEX_SIGNING_KEY_ID` | `config/keys/` | Ed25519 key |

## CLI

```
apex-package serve | keys generate | detect <zip>
             build|sign <zip> [--out f] [--download dir]
             inspect|verify|extract|runtime <package.apx> | cloud
             users create <email> <pass> | apikey create <email> | formats
```

## Known limitations

- No npm/Node built-in bundling (by design, stated in the error).
- No Android/JVM compilers; DEX must be produced before upload.
- Native/wasm packages are validated and packaged but only the JS reference
  runtime executes JS modules; `.dev`/`.alib` execution belongs to the native
  APEX Runtime.
- The APEX CLOUD deployment at `apex-cloud-0f5f.fly.dev` exposes
  `/api/v1/package/*`, but that is an esbuild JavaScript **Worker** host: it
  rejects anything that is not `export default { fetch(request, env) }`, so it
  cannot execute an `.apx` container. Artifacts are therefore stored in APEX
  CLOUD R2 objects (bucket resolved by id) and deployments are served by APEX
  PACKAGE's runtime route. The adapter probes and reports this instead of
  assuming, and never feeds the container to the Worker host.
- Metadata is stored in a local JSON store (pluggable); the source of truth for
  artifacts is the artifact store + APEX CLOUD.

## Deploying (Node host)

APEX PACKAGE runs as a single Node 20 process with a filesystem-backed
metadata store and artifact store. A production image is provided:

```bash
docker build -t apex-package .
docker run -p 8787:8787 \
  -v apex-data:/data \
  -e APEX_PUBLIC_URL=https://your-host.example.com \
  -e APEX_PACKAGE_KEY=... \
  -e APEX_JWT_SECRET=... \
  apex-package
```

Required runtime environment variables:

- `APEX_PACKAGE_KEY` — APEX CLOUD API key (sent as `X-API-Key`).
- `APEX_PUBLIC_URL` — public URL of this deployment (no trailing slash).
- `APEX_JWT_SECRET` — signing secret for local auth tokens.
- `PORT` (or `APEX_PORT`) — listen port (defaults to 8787).
- `APEX_DATA_DIR`, `APEX_ARTIFACT_DIR`, `APEX_WORK_DIR` — persistent paths
  (default to `/data`, `/data/artifacts`, `/data/builds` in the image).
- `APEX_SIGNING_KEY` / `APEX_SIGNING_KEY_ID` — optional PEM signing key
  (otherwise a key is generated under `config/keys`).

Mount a persistent volume at `/data` so metadata, artifacts and build work
directories survive restarts. Health check: `GET /health` (also
`/api/system/health`).

## Termux (Android)

APEX PACKAGE is dependency-free Node 20+ and runs on Termux:

```bash
# In Termux
pkg install nodejs git
git clone <this-repo> apex-package   # or extract apex-package-termux.tar.gz
cd apex-package
bash scripts/install-termux.sh
apex-package serve
```

The installer copies the project to `$HOME/apex-package`, links
`apex-package` into `$PREFIX/bin`, and creates the data directories.
Reach the dashboard from another device with
`APEX_HOST=0.0.0.0 apex-package serve`. A pre-built archive
(`apex-package-termux.tar.gz`) is provided for transfer to Android.

### Android APK (dashboard shell)

`apex-package-android-1.0.0.apk` installs the dashboard as a home-screen app.
It does not include the Node server: start the server in Termux on the same
phone (`apex-package serve`) and the app opens the dashboard directly, or run
the server on a computer (`APEX_HOST=0.0.0.0 apex-package serve`) and enter its
address on the app's connect screen. ZIP upload uses the system file picker;
downloaded `.apx` and source-bundle files are saved to `Downloads`.

The APK source is in `android/`. Rebuild with JDK 17+, Android build-tools and
platform `android.jar`:

```bash
ANDROID_BUILD_TOOLS=/path/to/build-tools \
ANDROID_JAR=/path/to/platforms/android-36/android.jar \
JAVA_HOME=/path/to/jdk \
bash android/build-apk.sh
```
