# Security model

## Threat model

| Threat | Control |
| --- | --- |
| Malicious archive (zip slip, symlinks, bombs) | `security/archive-guard.js` validates every entry before extraction and re-checks containment on write |
| Huge uploads / resource exhaustion | upload, extracted-bytes, file-count, per-file and compression-ratio limits; worker memory cap; hard build timeout |
| Uploaded code running on the API host | builds run in `child_process.fork` workers; nothing from the archive is executed during a build (TypeScript is transpiled, not run) |
| Build-time exfiltration | `security/network-guard.js` blocks `net`/`http`/`https`/`dns`/`fetch` inside the worker when `APEX_BUILD_NETWORK=deny` (default) |
| Credential leaks into the package | secrets scanner + production file selection; high-confidence findings fail the build |
| Tampered packages | per-entry SHA-256, integrity root, payload digest, Ed25519 signature over header+TOC+manifest+payload+trailer |
| Unauthorized access to packages | per-user ownership checks, access-controlled downloads, private runtime tokens |
| Token forgery | HMAC-SHA256 signed tokens, scrypt password hashes, hashed API keys (only prefix stored in clear) |

## Archive hardening

Rejected before anything touches disk: entries with `..`, absolute paths, Windows
drive letters, NUL bytes, names over 1024/255 bytes, symbolic links (mode bits),
special files, duplicate entries after normalisation, over-long archives, and
compression ratios above 1200:1 (with a stricter 200:1 policy in the guard).
Extraction re-normalises and re-verifies every destination path.

Tests: `tests/security.test.js` covers traversal, symlinks, duplicates, limits
and the network guard.

## What never enters a package

Directories: `node_modules`, `.git`, `.github`, `.gradle`, `.idea`, `.vscode`,
`build`, `dist`, `out`, `target`, `coverage`, `.next`, `.expo`, `.dart_tool`,
`vendor`, `test(s)`, `__tests__`, `e2e`, `cypress`, `docs`.

Files: `.env*`, `.npmrc`, `.gitignore`, editor/lint/format configs, bundler
configs, `tsconfig.json`, Docker files, lockfiles, keystores, private keys
(`.pem`, `.key`, `.p12`, `.jks`), source maps, `.d.ts`, README/Markdown, logs,
`.DS_Store`.

Every exclusion is written to the build log with its reason. Manifest
`build.include`/`build.exclude` globs can override the defaults, and compiled
bytecode (`.dex`/`.apk`) is re-included for Android/JVM builds because it is the
packaging input, never source.

## Secrets policy

Patterns (high confidence, fail the build): PEM private keys, AWS access key ids,
GitHub tokens, `sk-…` API keys, Google API keys, Slack tokens. Warnings:
JWTs, database URLs with inline passwords, generic `secret_key = "…"`
assignments. Findings are masked (`AKIAIO…(20 chars)`) — the value is never
logged, returned, or stored.

`.env` files are excluded even when they contain no secret, and the scanner still
reads them so a committed production secret is surfaced.

## Signing

- Ed25519 via `node:crypto`; keys generated locally (`apex-package keys generate`)
  into `config/keys/signing-key.pem` (0600, gitignored) and never transmitted.
- Signature covers every byte before the signature block plus the trailer's
  `sigOffset`, so header, manifest, TOC, payload and trailer cannot be altered
  independently.
- The package embeds the public key for identification only. **Trust** requires
  the key id to be present in the verifier's trust store; otherwise the runtime
  reports `trusted: false` and, when a trust store was supplied, refuses to load
  the app (`RUNTIME_UNTRUSTED_KEY`).
- Rotating keys: generate a new key, add its public PEM to the trust store, keep
  the old public key until previously signed packages are redeployed.

## Source protection — stated plainly

A production `.apx` contains compiled modules, not the project: development
files are gone, JavaScript is tokenised/minified and optionally base64 wrapped
(`enc=b64`), TypeScript is type-erased, and JSON/XML are re-encoded. **This raises
the cost of casual inspection; it does not make reverse engineering impossible.**
Anything shipped to a client can eventually be read by a determined attacker.
Real secrets must stay server-side (environment variables, APEX CLOUD secret
storage, or a server API the app calls with a capability), never inside the
package. Package signing protects integrity and identity, not confidentiality.

## Endpoint-only packaging

A `.apx` no longer contains the compiled module bodies. The build stores the
compiled source bundle in the artifact store (and mirrors it to APEX CLOUD) and
the `.apx` contains only thin endpoint stubs that reference that bundle by
content hash, plus the frontend assets and the manifest. Decompiling a `.apx`
therefore recovers only endpoint references and the frontend — never the
compiled modules or the original source. The APEX Runtime resolves each stub
against the stored bundle at load time. This raises the cost of reverse
engineering further; it does not make it impossible, and it is not encryption —
the bundle is stored and served as data, and a determined attacker with access
to the bundle could still read it.

## Runtime sandbox

`runtime-adapter/apex-runtime.js` executes the entry module inside a
`node:vm` context exposing only `module`, `exports`, `require` (package-local
only), `console`, `__apex`, and standard JS built-ins. No `fs`, `process`,
`child_process`, or raw `fetch`: network access is injected only when the
manifest declares `network.fetch` **and** the host grants it. Execution is
time-limited (`timeoutMs`, default 5 s). This is a capability gate, not a
security boundary against hostile native code — `.dev`/`.alib` modules should be
run by the native APEX Runtime with OS-level isolation.

## Operational checklist

- [ ] Set `APEX_JWT_SECRET` to a long random value (the default is insecure and
      meant for local development only).
- [ ] Keep `config/keys/` and `.env` out of version control (both are gitignored).
- [ ] Run behind TLS; set `APEX_PUBLIC_URL` to the real https origin so
      deployment URLs are correct.
- [ ] Back up `data/` (metadata) and `artifacts/` (packages).
- [ ] Restrict who can obtain `APEX_CLOUD_TOKEN`; it is used server-side only.
- [ ] Rotate runtime tokens by redeploying private packages.
- [ ] For high-assurance builds, place the worker in a network-namespaced
      container in addition to the in-process guard.
