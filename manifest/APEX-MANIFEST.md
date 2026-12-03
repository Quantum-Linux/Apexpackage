# APEX Manifest

The APEX Manifest is the contract between an application and the APEXEND
platform: it declares identity, entry point, runtime compatibility, requested
capabilities, build behaviour, resources and deployment policy. APEX PACKAGE
refuses to build a project whose manifest violates it, and every `.apex` package
carries the normalised manifest inside the container.

| Artifact | Path |
| --- | --- |
| JSON Schema (normative structure) | [`manifest/apex-manifest.schema.json`](apex-manifest.schema.json) |
| Schema evaluator | [`manifest/json-schema.js`](json-schema.js) |
| Semantic validator | [`manifest/validator.js`](validator.js) |
| Normalisation + generation | [`manifest/schema.js`](schema.js), [`manifest/index.js`](index.js) |
| AML form | defined in [`docs/FORMATS.md`](../docs/FORMATS.md) |

## Authoring forms

One of these files, in this order of precedence:

1. `apex.manifest.aml` / `apex.manifest.xml` (AML)
2. `apex.manifest.json`
3. `apexend.json` / `apex.json` / `app.manifest.json`
4. *nothing* — a manifest is generated from the detected project, and every
   generated field is listed in `build.generatedFields` in the API response.

All forms normalise into one object, validated against the JSON Schema **and**
the semantic rules. Unknown top-level keys are preserved (forward compatible);
security-relevant mistakes are never warnings.

## Canonical manifest

```json
{
  "name": "APEX Sample App",
  "id": "com.apexend.sample",
  "version": "1.2.0",
  "entry": "src/main.js",
  "runtime": { "version": "1.0.0", "engine": "apex-runtime" },
  "capabilities": ["storage.read"],
  "dependencies": [{ "id": "apex.ui", "version": "^1.0.0" }],
  "build": {
    "targets": ["web", "apex"],
    "minify": true,
    "obfuscate": false,
    "stripDebug": true,
    "sourceMaps": false,
    "include": [],
    "exclude": []
  },
  "resources": [{ "path": "assets/logo.svg", "type": "image" }],
  "permissions": { "capabilities": ["storage.read"], "filesystem": [], "network": [] },
  "deployment": { "provider": "apex-cloud", "access": "private", "autoDeploy": true },
  "security": { "signing": true, "requireSignature": true, "obfuscateSymbols": false }
}
```

### Rules

| Field | Rule | Failure code |
| --- | --- | --- |
| `name` | string, 1–80 chars | `SCHEMA_MIN_LENGTH` / `INVALID` |
| `id` | reverse-DNS: `com.example.app`, lowercase | `INVALID_ID` |
| `version` | `MAJOR.MINOR.PATCH[-tag]` | `INVALID_VERSION` |
| `entry` | relative path, no `..`, no leading `/` | `INVALID_ENTRY` |
| `runtime.version` | numeric `1`, `1.0` or `1.0.0`; major must match the host | `INVALID` / `RUNTIME_INCOMPATIBLE` |
| `capabilities` | each from the capability list | `UNKNOWN_CAPABILITY` |
| `permissions.capabilities` | subset of `capabilities` | `PERMISSION_NOT_DECLARED` |
| `dependencies[].id` | `[A-Za-z0-9][A-Za-z0-9._-]*` | `SCHEMA_PATTERN` |
| `build.targets` | `web`, `android`, `wasm`, `native`, `apex` | `UNKNOWN_TARGET` |
| `deployment.access` | `private`, `authenticated`, `public` | `INVALID_ACCESS` |
| `deployment.provider` | must be `apex-cloud` | warning `NON_APEX_PROVIDER` |
| `security.exposeSources` | must not be `true` | `UNSAFE_SECURITY_SETTING` |
| `security.signing: false` | allowed, but package cannot verify | warning `UNSIGNED_PACKAGE` |

### Capabilities

`storage.read`, `storage.write`, `network.fetch`, `network.socket`,
`device.camera`, `device.microphone`, `device.location`,
`device.notifications`, `device.filesystem`, `accounts.profile`,
`database.query`, `runtime.threads`, `runtime.native`.

A capability is only usable at runtime when it is **declared** in the manifest
and **granted** by the host. `runtime.native` without a native/android target is
flagged. `accounts.profile` requires APEX Accounts (see
[`accounts/APEX-ACCOUNTS.md`](../accounts/APEX-ACCOUNTS.md)).

### Targets

`web` (JS/TS/HTML), `android` (prebuilt DEX/APK, or Java/Kotlin sources compiled
with a local Gradle), `wasm` (prebuilt module), `native` (ELF shared object),
`apex` (the container target itself). A target the toolchain cannot produce is a
build error, not a silent downgrade.

## AML form

```aml
@aml version=1
<manifest name="APEX Sample App" id="com.apexend.sample" version="1.2.0" entry="src/main.js">
  <runtime version="1.0.0" engine="apex-runtime"/>
  <capabilities>
    <capability name="storage.read"/>
  </capabilities>
  <build minify=true>
    <target name="web"/>
    <target name="apex"/>
  </build>
  <permissions>
    <capability name="storage.read"/>
  </permissions>
  <deployment provider="apex-cloud" access="private" autoDeploy=true/>
  <security signing=true requireSignature=true/>
</manifest>
```

The manifest embedded in a `.apex` package is this AML form, so a runtime can
enforce capabilities without parsing the author's original JSON.

## Validation output

```json
{
  "valid": false,
  "errors": [{ "path": "capabilities", "code": "UNKNOWN_CAPABILITY", "message": "Unknown capability \"teleportation\"…" }],
  "warnings": [{ "path": "security.signing", "code": "UNSIGNED_PACKAGE", "message": "…" }]
}
```

Structural issues come from the JSON Schema (`SCHEMA_*` codes); semantic issues
come from `validator.js`. Both must pass. `assertValidManifest()` throws
`MANIFEST_INVALID` carrying the same issue list, which the API returns on a
failed build.
