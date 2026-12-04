# APEX Test App

A minimal project that smoke-tests the APEX PACKAGE pipeline and runtime.
Use it to confirm that your installation, build engine and runtime work
before you package your own project.

It exercises:

- relative module linking (`src/lib/checks.js`)
- JSON config bundling (`config/test.json` → `.ajson`)
- XML → `.AML` resource conversion (`assets/test.xml`)
- CSS resource packaging (`styles/test.css`)
- the `__apex` runtime API (app info, runtime version, resource listing)

## Build and run

```bash
node scripts/make-test-app.js
node bin/apex-package.js build examples/test-app.zip --out /tmp/test.apx
node bin/apex-package.js verify /tmp/test.apx
node bin/apex-package.js runtime /tmp/test.apx
```

A successful run prints a report with `"ok": true` and four passing checks
(`module-link`, `json-config`, `resources`, `runtime-api`).

## Prebuilt package

The repository also ships `test.apx` (with `test.source-bundle.json`, the
compiled modules that endpoint-only packages load at runtime). Run it directly:

```bash
node bin/apex-package.js verify test.apx
node bin/apex-package.js runtime test.apx
```

`test.apx` is a deliberately public smoke test, so its source bundle is
included; normal packages keep their compiled modules server-side.
