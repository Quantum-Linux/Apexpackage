# APEX PACKAGE — Setup Guide

This guide covers installing and running APEX PACKAGE on a developer machine,
in Docker, and on Termux (Android). It assumes Node.js ≥ 20.

## Fast path (one command)

```bash
git clone https://github.com/Quantum-Linux/Apexpackage.git
cd Apexpackage
bash setup.sh --serve
```

`setup.sh` performs sections 2–5 below (dependencies, `.env`, signing key, data
directories) and starts the dashboard with `--serve`. It is idempotent.

On Windows, run `setup.cmd` once and `start.cmd` to start the dashboard. Both
files call the same Node CLI, so the setup and server are identical.

Skip to section 6 (first build). The manual sections remain for custom setups.

## Run on each platform

| Platform | How to run the server | Dashboard app |
| --- | --- | --- |
| Linux / macOS | `bash setup.sh --serve` or `npm start` | Any browser; install as a PWA if wanted |
| Windows | `setup.cmd`, then `start.cmd` (or `npm start`) | Edge/Chrome; install as a PWA if wanted |
| Android | Termux: `bash scripts/install-termux.sh`, then `apex-package serve` | Chrome: open the dashboard and choose *Add to Home screen* |
| iOS / iPadOS | Run the server on a computer or a hosted Docker/Fly.io instance | Safari: open the dashboard, tap *Share* → *Add to Home Screen* |

iOS cannot run a Node.js server locally. Use a server on your computer, on
Fly.io, or on any Docker host, and open its URL on the iPhone or iPad. The
dashboard is a web app (PWA), so it installs to the home screen, fills the
screen, and keeps the app shell cached. Builds still need a live server
connection. The same PWA install works on Android Chrome.

The server code is plain Node.js with no native modules, and all scripts the
server uses are cross-platform. `setup.sh`, `scripts/termux-menu.sh` and
`scripts/install-termux.sh` are bash helpers; Windows uses `setup.cmd`,
`start.cmd` and the CLI.

## 1. Prerequisites

- Node.js ≥ 20 (`node --version`).
- npm (bundled with Node) — used only for the optional TypeScript compiler.
- Git (optional, for cloning).
- For APEX CLOUD integration: an APEX CLOUD API key (`APEX_PACKAGE_KEY`).

No native modules are required: the core runs on Linux, macOS, Windows and
Android dev shells (Acode/Spck/Termux).

## 2. Clone and install

```bash
git clone https://github.com/Quantum-Linux/Apexpackage.git
cd Apexpackage
npm install          # installs optional TypeScript compiler only
```

APEX PACKAGE is dependency-free at runtime; `npm install` pulls the optional
`typescript` devDependency. If you skip it, TypeScript projects are still
detected but reported as unavailable by `/api/system/capabilities`.

## 3. Generate a signing key

Packages are signed with Ed25519. Generate a key pair once per deployment:

```bash
node bin/apex-package.js keys generate
# writes config/keys/signing-key.pem, signing-key.pub.pem, signing-key.json
```

`config/keys/` is gitignored and must never be committed. In production, supply
the key via `APEX_SIGNING_KEY` (PKCS8 PEM) instead of relying on the file.

## 4. Configure environment

```bash
cp .env.example .env
```

Edit `.env`. Minimum for local development:

```ini
APEX_PORT=8787
APEX_HOST=0.0.0.0
APEX_PUBLIC_URL=http://localhost:8787
APEX_JWT_SECRET=change-me-in-production
```

For APEX CLOUD storage/deployment:

```ini
APEX_CLOUD_URL=https://apex-cloud-0f5f.fly.dev
APEX_PACKAGE_KEY=...        # APEX CLOUD API key, sent as X-API-Key (preferred)
APEX_CLOUD_BUCKET=apex-packages
```

Alternative credentials (pick one): `APEX_CLOUD_TOKEN` (Bearer) or
`APEX_CLOUD_EMAIL` + `APEX_CLOUD_PASSWORD`. Leave all empty to run in local
mirror-only mode (reported by the adapter).

Optional: Cloudflare R2 / generic HTTP DB storage via `APEX_STORAGE_PROVIDER`
(`apex` | `cloudflare` | `custom` | `local` | `auto`) and the related
`CLOUDFLARE_*` / `STORAGE_API_*` variables. See `.env.example`.

## 5. Run the service

```bash
node bin/apex-package.js serve
# dashboard + API: http://localhost:8787/
```

Create an account:

```bash
node bin/apex-package.js users create you@example.com 'password123'
# or use the dashboard sign-up
```

## 6. First build (sample)

```bash
node scripts/make-sample-zip.js
node bin/apex-package.js build examples/sample-app.zip --out /tmp/sample.apx
node bin/apex-package.js verify /tmp/sample.apx
node bin/apex-package.js runtime /tmp/sample.apx
```

Or use the prebuilt self-test package:

```bash
node bin/apex-package.js verify test.apx
node bin/apex-package.js runtime test.apx
```

`test.apx` prints `"ok": true` with four passing checks when module linking,
JSON config, resources and the runtime sandbox all work. Its source is in
`examples/test-app/`; rebuild it with `node scripts/make-test-app.js`.

Run the test suite:

```bash
npm test
node scripts/e2e-demo.js    # end-to-end walkthrough against mock APEX CLOUD
```

## 7. Docker

```bash
docker build -t apex-package .
docker run -p 8787:8787 \
  -v apex-data:/data \
  -e APEX_PUBLIC_URL=https://your-host.example.com \
  -e APEX_PACKAGE_KEY=... \
  -e APEX_JWT_SECRET=... \
  apex-package
```

Persistent paths (defaults shown): `APEX_DATA_DIR=/data`,
`APEX_ARTIFACT_DIR=/data/artifacts`, `APEX_WORK_DIR=/data/builds`.

## 8. Termux (Android)

```bash
# From the extracted project directory:
bash scripts/install-termux.sh

# Or one-shot from the release archive:
tar -xzf apex-package-termux.tar.gz
cd apex-package
bash scripts/install-termux.sh
```

The installer copies the project to `$HOME/apex-package`, symlinks
`apex-package` and `apex-menu` into `$PREFIX/bin`, and creates data dirs.

You can also install the dashboard on the Android home screen: open
`http://<phone-or-server>:8787/` in Chrome, open the menu, and choose *Add to
Home screen* → *Install*. It opens full screen like an app and keeps the shell
cached; builds need the server running.

Then:

```bash
apex-package serve            # start dashboard + API (default port 8787)
apex-package --help           # CLI help
apex-package keys generate    # generate a signing key
apex-package sign app.zip --download ~/storage/downloads   # sign + download .apx
apex-menu                     # colourful interactive menu
```

To reach the dashboard from another device on Termux, bind to all interfaces:

```bash
APEX_HOST=0.0.0.0 apex-package serve
```

Secrets live in `$HOME/apex-package/.env` (or set `APEX_INSTALL_DIR`).

### Interactive menu (`apex-menu`)

`apex-menu` is a colourful bash menu wrapping the CLI. Top-level options:

1. API settings (APEX CLOUD / Cloudflare / custom DB / provider / JWT / port / AI-MCP secret)
2. Encrypt / Decrypt (AES-256 files, archives, .apx wrapping, hashing, base64)
3. Login / Sign-up (create users, issue API keys, cloud auth probe)
4. ls (projects in the user directory)
5. Sign & package (.apx) — build, sign, verify, copy to Downloads
6. Detect project
7. Inspect package
8. Verify package
9. Extract package
10. Run package (runtime)
11. Signing keys
12. Cloud probe
13. Serve dashboard
14. Formats
15. Clean temp builds
16. About / version

API settings write to `$INSTALL_DIR/.env`. Saving a key replaces its old line
(no duplicates). Leaving a port or host field empty keeps the current value.
Values are stored in plaintext in `.env` (standard for local dev).

Option 9 sets `APEX_API_SECRET`, the API secret for AI / MCP clients. Leave the
prompt empty to generate a random secret. Restart the server after saving.

### Connect an AI client (MCP)

APEX PACKAGE serves an MCP endpoint at `POST /mcp`. The AI client needs the URL
and a credential:

- the static API secret from API settings (`Authorization: Bearer <APEX_API_SECRET>`), or
- an API key created in the dashboard *AI / MCP access* panel or with
  `apex-package apikey create <email> [name]`.

Clients that support HTTP MCP use `http://<host>:8787/mcp` directly. Clients
that only support stdio use the bundled bridge:

```bash
APEX_MCP_URL=http://localhost:8787/mcp APEX_API_SECRET=<secret> node bin/apex-mcp.js
```

`apex-package mcp` prints the endpoint, tool list and a ready client config.
Tools: build a package from a base64 ZIP, list builds/packages, get details,
download the `.apx` and its source bundle, deploy, read runtime info, and read
capabilities. The `apex_build_package` tool uses the same upload rate limit as
`POST /api/uploads` (30 uploads per minute per user and IP).

Option 5 (Sign & package) builds, signs, verifies, then offers to copy the
`.apx` and its source bundle to Downloads. If no Downloads folder exists, it
offers to run `termux-setup-storage`; you can also type any writable path.

## 9. Troubleshooting

- `Node.js >=20 required`: upgrade Node. On Termux use `pkg install nodejs`.
- No Downloads folder on Termux (or copy to Downloads fails): run `termux-setup-storage` once and allow storage permission. Then `~/storage/downloads` exists and the menu finds it.
- `apex-package` / `apex-menu` not found: run `bash scripts/install-termux.sh` from the project dir. If the bin dir is not on your PATH (common on non-Termux Linux), add it: `export PATH="$HOME/.local/bin:$PATH"` (or `$PREFIX/bin` on Termux), or run the menu directly: `bash scripts/termux-menu.sh` / `bash "$HOME/apex-package/scripts/termux-menu.sh"`.
- Build fails with `UNSUPPORTED_DEPENDENCY`: the project imports an npm
  package or Node built-in. Bundle it first (e.g. with esbuild) or vendor the
  source into the project.
- Android/JVM builds require pre-produced DEX bytecode (`.dex`/`.apk`);
  APEX PACKAGE does not ship a compiler.
- `.dev` / `.alib` / `.awasm` packages are validated and packaged, but only
  the JS reference runtime executes JS modules; use the native APEX Runtime
  for those targets.
- APEX CLOUD `/api/v1/package/*` is a JS Worker host and cannot execute
  `.apx`; artifacts are stored in APEX CLOUD R2 and served by APEX PACKAGE's
  runtime route.
