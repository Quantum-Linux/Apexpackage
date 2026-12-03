# Architecture

## Request flow

```
┌────────────┐   multipart ZIP    ┌───────────────────────────────────────────┐
│ Dashboard  │ ─────────────────▶ │ api/server.js                             │
│ / CLI      │                    │  auth → service.uploadProject()            │
└────────────┘                    │   • archive guard validates the ZIP       │
                                  │   • upload persisted (data/uploads/)      │
                                  │   • cloud.uploadSource() mirrors it       │
                                  │   • engine.createBuild() → queued record  │
                                  └───────────────┬───────────────────────────┘
                                                  │ fork()
                                  ┌───────────────▼───────────────────────────┐
                                  │ workers/build-worker.js  (isolated)      │
                                  │  build-engine/pipeline.js                │
                                  │   analyzing   validate → extract → detect│
                                  │               → manifest → secrets scan  │
                                  │               → production file selection│
                                  │   compiling   compiler/registry pipeline │
                                  │   transforming transformer/ registry     │
                                  │   packaging   packager/apex-writer.js    │
                                  │   signing     signing/keys.js (Ed25519)  │
                                  │   → artifact written, read back+verified │
                                  └───────────────┬───────────────────────────┘
                                                  │ IPC result (no credentials)
                                  ┌───────────────▼───────────────────────────┐
                                  │ build-engine/engine.js                    │
                                  │   uploading → cloud.uploadArtifact()      │
                                  │   deploying → cloud.createDeployment()    │
                                  │   → packages/deployments records          │
                                  └───────────────┬───────────────────────────┘
                                                  │
             GET /api/runtime/:appId[/package]    ▼
                                  ┌───────────────────────────────────────────┐
                                  │ runtime-adapter/apex-runtime.js           │
                                  │  integrity → signature → compatibility    │
                                  │  → module resolution → capability sandbox │
                                  └───────────────────────────────────────────┘
```

## Design rules

1. **The API server never builds.** Compilation happens in a forked worker with
   `--max-old-space-size`; the engine enforces a hard wall-clock timeout and
   kills the process tree on cancel. The worker holds no cloud credentials.
2. **Compilers are independent modules** registered in `compiler/registry.js`
   with an `availability()` probe. A pipeline that cannot run says why, and the
   reason is surfaced by `GET /api/system/capabilities` before a build starts.
3. **No silent degradation.** Missing toolchain → build fails with
   `COMPILER_UNAVAILABLE`; npm dependency → `UNSUPPORTED_DEPENDENCY`; a secret
   in a shipped file → `SECRETS_DETECTED`; a missing cloud route → capability
   note + R2 fallback, recorded per artifact (`packages.cloud.provider`).
4. **Everything shipped is verified.** The pipeline re-reads the artifact it just
   wrote and checks integrity + signature before persisting it. Download and
   runtime paths verify again.
5. **Ownership is enforced in the service layer**, not in the UI and not only in
   routes — every package/build/deployment lookup takes a user id.

## Build states

`queued → analyzing → compiling → transforming → packaging → signing →
uploading → deploying → completed` with `failed` / `cancelled` reachable from
every non-terminal state (`build-engine/states.js`). Transitions are validated;
`GET /api/builds/:id` returns the current state and log tail, and
`/api/builds/:id/logs?after=N` is the incremental log endpoint the dashboard
polls.

## Storage

| Data | Location | Notes |
| --- | --- | --- |
| uploads | `data/uploads/<uploadId>.zip` | re-buildable, never executed |
| metadata | `data/apex-package.json` | atomic replace, mutex-serialised |
| artifacts | `artifacts/packages/<packageId>/<sha16>.apex` | content addressed |
| build workspaces | `var/builds/<buildId>/` | deleted at the end of every build |
| signing keys | `config/keys/` | gitignored, 0600 private key |
| cloud copies | APEX CLOUD R2 / package API | recorded per package |

## Detector scoring

Each detector returns evidence with weights; the highest score wins and the full
evidence list is written to the build log. Examples: `package.json` +30,
`tsconfig.json` +25, `AndroidManifest.xml` in a Gradle layout +60, `.wasm` with a
valid `\0asm` signature +60, prebuilt `.dex` +25…45. Ties are broken
deterministically and the runner-up languages are reported, so a surprising
classification is always diagnosable from the response and the build log.
deterministically and the runner-up languages are reported so a surprising
classification is diagnosable.

## Extension points

- **New language**: add `detector/detectors/<lang>.js` (evidence), a compiler
  module, and a registry entry. Nothing else changes.
- **New APEX format**: add a codec under `formats/`, a transformer, and document
  it in FORMATS.md.
- **Different metadata store**: implement the four methods used from
  `storage/file-store.js` (`get/list/set/find/transaction`).
- **APEX Accounts**: set `APEX_ACCOUNTS_URL`/`APEX_ACCOUNTS_JWKS_URL`; tokens
  from that issuer are resolved by `api/auth.js` and mirrored as local users.
