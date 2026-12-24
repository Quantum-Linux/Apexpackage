# APEX PACKAGE HTTP API

Base URL: `APEX_PUBLIC_URL` (default `http://localhost:8787`).
All responses are JSON unless noted. Errors use:

```json
{ "error": { "code": "BUILD_NOT_FOUND", "message": "…", "details": {} } }
```

Authentication: `Authorization: Bearer <session token>` or
`X-API-Key: apex_pk_…`. Session tokens come from `/api/auth/*`; API keys from
`POST /api/auth/api-keys`. A static API secret (`APEX_API_SECRET`, set in
`apex-menu` → API settings or `.env`) is also accepted in either header and is
intended for AI / MCP clients. When `APEX_ACCOUNTS_URL` is set, bearer tokens that the
local secret cannot verify are verified by APEX Accounts (introspection, or JWKS
when configured); an unreachable identity service answers 502
`ACCOUNTS_UNAVAILABLE`, a bad token 401 `INVALID_TOKEN` with the reason. See
[../accounts/APEX-ACCOUNTS.md](../accounts/APEX-ACCOUNTS.md).

Rate limits: 20 auth attempts / minute / IP, 30 uploads / minute / user+IP.
The MCP tool `apex_build_package` uses the same upload limit and bucket as
`POST /api/uploads`; when the limit is reached it returns `RATE_LIMITED`.

---

## Auth

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | `{email,password,name?}` | 201 `{user, token}` |
| POST | `/api/auth/login` | `{email,password}` | 200 `{user, token}` |
| GET | `/api/auth/me` | – | `{user, apiKeys[]}` |
| POST | `/api/auth/api-keys` | `{name?}` | 201 `{id,prefix,key}` (key shown once) |
| GET | `/api/auth/api-keys` | – | `{apiKeys[]}` |
| DELETE | `/api/auth/api-keys/:id` | – | `{ok:true}` |

Errors: `INVALID_CREDENTIALS` (401), `EMAIL_TAKEN` (409), `WEAK_PASSWORD` (400),
`INVALID_API_KEY` (401), `RATE_LIMITED` (429).

## Projects and uploads

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/projects` | `{name, appId?}` | 201 project |
| GET | `/api/projects` | – | `{projects[]}` |
| POST | `/api/uploads` | `multipart/form-data` with `file` (ZIP), optional `projectName`, `appId`, `projectId`, `autoBuild` | 201 `{upload, project, build}` |

`upload` includes `bytes`, `sha256`, `cloudSync` (`{ok, provider, key, error}`).
Validation failures return 400 with `ARCHIVE_NOT_ZIP`, `ARCHIVE_PATH_TRAVERSAL`,
`ARCHIVE_SYMLINK`, `ARCHIVE_DUPLICATE_ENTRY`, `ARCHIVE_TOO_MANY_FILES`,
`ARCHIVE_TOO_LARGE`, `ARCHIVE_COMPRESSION_BOMB`. Oversized bodies: 413.

## Builds

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/builds` | `{uploadId, appId?, name?, access?}` | 202 `{build:{id,status}}` |
| GET | `/api/builds?projectId=&status=&limit=` | – | `{builds[]}` (summaries) |
| GET | `/api/builds/:id` | – | `{build}` incl. last 100 log lines |
| GET | `/api/builds/:id/logs?after=N` | – | `{status, total, nextAfter, logs[], error}` |
| POST | `/api/builds/:id/cancel` | – | `{ok:true,status:"cancelled"}` |

Build object:

```json
{
  "id": "bld_…", "status": "completed", "language": "javascript",
  "compiler": "apex-js-compiler@1", "pipeline": ["js-module"],
  "userId": "usr_…", "projectId": "prj_…", "uploadId": "upl_…",
  "packageId": "com-apexend-sample-1.2.0-ab12cd",
  "logs": [{"t": "…", "level": "info|state|warn|error", "message": "…"}],
  "error": null,
  "package": {"packageId":"…","appId":"…","version":"1.2.0","bytes":6495,"digest":"sha256:…","entries":7,"access":"private"},
  "deployment": {"url":"…","provider":"r2-metadata","status":"active"},
  "stats": {"files":8,"excluded":3,"modules":2,"resources":5,"originalBytes":4846,"packagedBytes":6495,"durationMs":210},
  "detection": {"language":"javascript","confidence":0.99,"evidence":[…]},
  "manifest": {"appId":"com.apexend.sample","generatedFields":[],"sourcePath":"apex.manifest.json"},
  "signing": {"keyId":"apex-…","publicKeyPem":"…"},
  "createdAt": "…", "startedAt": "…", "completedAt": "…"
}
```

Failure codes include `ARCHIVE_*`, `UPLOAD_TOO_LARGE`, `PROJECT_EMPTY`,
`SECRETS_DETECTED`, `MANIFEST_INVALID`, `COMPILER_UNAVAILABLE`,
`UNSUPPORTED_DEPENDENCY`, `MODULE_NOT_FOUND`, `TS_COMPILE_ERROR`,
`COMPILE_FAILED`, `PACKAGE_*`, `SIGNING_FAILED`, `SIGNING_KEY_MISSING`,
`BUILD_TIMEOUT`, `BUILD_INTERRUPTED`, `WORKER_EXIT`. Each failure carries
`message` and usually `hint` with the next action.

## Packages

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/packages?appId=&projectId=` | `{packages[]}` summaries |
| GET | `/api/packages/:id` | `{package}` with header, integrity, manifest, entries, cloud, deployments, inspection |
| GET | `/api/packages/:id/download` | `application/vnd.apx.package` + `x-apex-package-digest`, `x-apex-package-signature` |
| GET | `/api/packages/:id/source-bundle` | `source-bundle.json` (`application/json`) + `x-apex-source-bundle-digest` |
| POST | `/api/packages/:id/deploy` (`{access?}`) | 201 `{deployment}` |
| DELETE | `/api/packages/:id` | `{ok:true, packageId}` (removes artifact + deployments) |
| GET | `/api/apps/:appId/versions` | `{appId, versions[], latest}` |

## Deployments

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/deployments` | `{deployments[]}` |
| GET | `/api/deployments/:id` | `{deployment}` |
| POST | `/api/package/deploy` (`{packageId, access?}`) | 201 `{deployment}` |

Deployment object includes `url`, `localRuntimeUrl`, `cloudRuntimeUrl`,
`provider` (`package-api` \| `r2-metadata` \| `local`), `access`, `status`,
`runtimeToken` (private packages, 30 days).

## Runtime

| Method | Path | Auth | Response |
| --- | --- | --- | --- |
| GET | `/api/runtime/:appId?token=&version=` | per package access | metadata document |
| GET | `/api/runtime/:appId/package?token=` | per package access | `.apx` bytes |
| GET | `/runtime/:appId?token=` | per package access | metadata (or package when `Accept: application/vnd.apx.package`) |
| GET | `/runtime/:appId/package?token=` | per package access | `.apx` bytes |

Access rules: `public` → open; `authenticated` → any valid bearer/API key;
`private` → valid runtime token **or** the package owner. Denials are 401
`RUNTIME_ACCESS_DENIED`; unknown apps 404 `APP_NOT_FOUND`.

Metadata document:

```json
{
  "appId": "com.apexend.sample", "appName": "APEX Sample App", "version": "1.2.0",
  "packageId": "com-apexend-sample-1.2.0-ab12cd", "runtimeVersion": "1.0.0",
  "entry": "src/main.ajs", "target": "web", "access": "private",
  "digest": "sha256:…",
  "signature": {"algorithm":"ed25519","keyId":"apex-…","publicKey":"…"},
  "packageUrl": "https://…/runtime/com.apexend.sample/package",
  "entries": 7, "deployedAt": "…"
}
```

## MCP (AI clients)

`POST /mcp` speaks the Model Context Protocol (Streamable HTTP, JSON-RPC 2.0).
Auth is the same as the rest of the API: `Authorization: Bearer <APEX_API_SECRET>`
(or an API key / session token) or `X-API-Key: <secret>`. `GET /mcp` answers 405
because this server does not open a standalone SSE stream.

Supported methods: `initialize`, `notifications/initialized` (202), `ping`,
`tools/list`, `tools/call`. Tool failures come back as a normal tool result
with `isError: true`. `apex_build_package` counts against the same 30 uploads /
minute / user+IP limit as `POST /api/uploads`.

| Tool | Purpose |
| --- | --- |
| `apex_build_package` | Upload a base64 ZIP, run the real build pipeline, sign it, wait for the result and return package details |
| `apex_list_builds` | List recent builds |
| `apex_get_build` | One build with error and log tail |
| `apex_list_packages` | List packages |
| `apex_get_package` | Package details: manifest, entries, signature, digest, deployments |
| `apex_download_package` | Signed `.apx` as base64 + digest + signature status |
| `apex_download_source_bundle` | Source bundle JSON (compiled modules) |
| `apex_deploy_package` | Create or refresh a runtime deployment |
| `apex_runtime_info` | Runtime metadata and URLs for an app |
| `apex_capabilities` | Compilers, limits, formats, signing, cloud and MCP state |

AI clients that only support stdio can run the bundled bridge:

```bash
APEX_MCP_URL=http://localhost:8787/mcp APEX_API_SECRET=<secret> node bin/apex-mcp.js
```

The bridge reads newline-delimited JSON-RPC from stdin and forwards each message
to `POST /mcp`. It also reads `APEX_MCP_URL` / `APEX_API_SECRET` from `.env`.

## System

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/system/health` | `{ok, service, version, uptimeSeconds, cloud:{baseUrl, reachable, detail}}` |
| GET | `/api/system/capabilities` | compilers (availability + reason), limits, formats, cloud capability probe, auth mode (incl. the live APEX Accounts endpoint probe when configured), signing key id |
| GET | `/api/system/cloud?force=1` | full APEX CLOUD capability report incl. per-endpoint probe results and notes |

## Proposed-contract aliases

`POST /api/package/upload` → `/api/uploads`,
`POST /api/package/build` → `/api/builds`,
`GET /api/package/build/:id` → `/api/builds/:id`,
`GET /api/package/:id` → `/api/packages/:id`,
`POST /api/package/deploy` → `/api/package/deploy` (native).

## Dashboard

`GET /` serves the developer dashboard (static files from `dashboard/`; no build
step). It uses exactly the endpoints above. The browser flow is: sign in → drop
a project ZIP → build and sign → **Download .apx** and **Download source
bundle** → optional deploy. The *AI / MCP access* panel shows the `/mcp`
endpoint, creates API keys for AI clients and copies a ready client config.
