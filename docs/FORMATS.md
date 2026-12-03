# APEX PACKAGE format specifications (v1)

Normative description of every format APEX PACKAGE produces. All integers are
little endian. Sizes are bytes. “MUST”/“MUST NOT” are normative.

---

## 1. `.apex` application package

A `.apex` file is a self-describing binary container. It is **not** a ZIP.

```
offset  field
0       magic              8 bytes  "APEXPKG\0"
8       formatVersion      u16      currently 1
10      flags              u16      bit0 = signed, bit1 = obfuscated payloads
12      headerLength       u32
16      header             headerLength bytes, UTF-8 JSON
        payloadOffset      u32      absolute offset of the payload
        tocLength          u32
        toc                tocLength bytes, UTF-8 JSON
        manifestLength     u32
        manifest           manifestLength bytes, UTF-8 AML text
        payload            concatenated entry bytes (toc.payloadLength bytes)
        integrityLength    u32
        integrity          integrityLength bytes, UTF-8 JSON
        signature          sigLength bytes (0 when unsigned, 64 when Ed25519)
        trailer            u32 sigLength | u64 sigOffset | "APEXEND\0" (8)
```

### 1.1 Header JSON

```json
{
  "formatVersion": 1,
  "packageId": "com-apexend-sample-1.2.0-ab12cd",
  "appId": "com.apexend.sample",
  "appName": "APEX Sample App",
  "appVersion": "1.2.0",
  "runtimeVersion": "1.0.0",
  "entry": "src/main.ajs",
  "target": "web",
  "buildId": "bld_…",
  "projectId": "prj_…",
  "createdAt": "2026-12-01T00:00:00.000Z",
  "flags": { "signed": true, "obfuscated": false },
  "capabilities": ["storage.read"],
  "permissions": { "capabilities": ["storage.read"], "filesystem": [], "network": [] },
  "build": { "compiler": "apex-js-compiler@1", "pipeline": ["js-module"], "…": "…" },
  "signature": { "alg": "ed25519", "keyId": "apex-…", "publicKey": "-----BEGIN PUBLIC KEY-----…" }
}
```

`signature.publicKey` is included so a runtime can report identity; **trust** is
decided by the runtime trust store, not by the embedded key (see §1.4).

### 1.2 TOC JSON

```json
{ "payloadLength": 5123, "count": 7, "offsetBase": "payload",
  "entries": [
    { "path": "src/main.ajs", "kind": "module", "offset": 0, "size": 618,
      "sha256": "…", "meta": { "originalPath": "src/main.js" } }
  ] }
```

- `offset` is **relative to payloadOffset** (keeps the table size independent of
  its own serialisation, so the container is deterministic).
- `path` MUST be a POSIX relative path without `..` or a leading `/`.
- Reserved paths (`manifest.AML`, `META/*`) MUST NOT appear in the TOC.
- `kind` ∈ `module | resource | config | markup | dex | wasm | native`.

### 1.3 Integrity JSON

```json
{ "algorithm": "sha256", "payloadLength": 5123, "payloadOffset": 900,
  "entryCount": 7,
  "entryRoot": "<sha256 of sorted 'path\0sha256' lines>",
  "payloadDigest": "<sha256 of the concatenated payload>",
  "generatedAt": "…" }
```

### 1.4 Signature

The signed byte string is:

```
SHA-256/Ed25519 input = all bytes before the signature block || u64(sigOffset)
```

The 8-byte trailer field binds the signature to its position, so header, TOC,
manifest, payload and integrity block are all covered. Verification steps:

1. magic and trailer present;
2. `formatVersion` supported;
3. `payloadOffset` equals the offset the reader lands on after the manifest;
4. every entry lies inside the payload and its SHA-256 matches;
5. `entryRoot` and `payloadDigest` match;
6. Ed25519 signature verifies against the key (and the key is trusted when a
   trust store is supplied).

A reader MUST reject the file on any failure. Reference implementation:
`packager/apex-writer.js`, `packager/apex-reader.js`, `signing/verifier.js`.

---

## 2. `.ajs` — APEX JavaScript module

Text container, one header line, then the compiled module body:

```
/*!APEX-JS 1 id=<module id> lang=js deps=<json array> enc=plain|b64 src=sha256:<hex> */
<body>
```

- `id` is the packaged module path (`src/main.ajs`).
- `deps` lists packaged paths this module requires (post-linking).
- `enc=b64` stores the body base64-encoded; that is the "obfuscated" build mode.
  It is **obfuscation**, not encryption (documented in SECURITY.md).
- `src` is the SHA-256 of the original source file, recorded for provenance.
- Body semantics: CommonJS (`module.exports`, `require`). Relative requires are
  rewritten at build time to `apex:<packaged path>`.
- Compilation performed: tokenisation, comment removal, `sourceMappingURL`
  removal, conservative minification (whitespace collapsed, **line breaks
  preserved** so automatic semicolon insertion is unchanged), dependency linking.

`decodeModule` in `compiler/module-format.js` is the reference reader.

## 3. `.ats` — APEX TypeScript module

Same container and semantics as `.ajs` with `lang=ts`. The body is the output of
the official TypeScript compiler (`transpileModule`, CommonJS, ES2021) — types
erased, comments removed. The original `.ts` source is **not** shipped. If the
TypeScript compiler is unavailable, the build fails (`COMPILER_UNAVAILABLE`);
there is no regex “TS support”.

---

## 4. `.AML` — APEX Markup Language

Line-oriented, deterministic markup. Grammar (v1):

```
document  := directive element
directive := "@aml version=1"
element   := open element* close | selfclose | text
open      := "<" NAME attr* ">"
selfclose := "<" NAME attr* "/>"
close     := "</" NAME ">"
text      := "#text" JSON-STRING
attr      := NAME "=" (JSON-STRING | NUMBER | "true" | "false")
NAME      := [A-Za-z_][A-Za-z0-9_.:-]*
```

Rules:

- The document MUST start with `@aml version=1`.
- Exactly one root element.
- Attribute values are typed: quoted = string, bare numeric = number,
  `true`/`false` = boolean.
- Duplicate attributes and mismatched/unclosed tags are errors.
- Serialisation sorts attributes by name, so XML that differs only in attribute
  order produces identical AML.
- Comments in the source XML are dropped; text nodes are trimmed and internal
  whitespace runs collapsed; CDATA is preserved as a text node.

`.AML` is the on-disk form of the application manifest inside `.apex`
(`manifest.AML`). XML resources are converted to `.AML` by parsing into a tree
and re-serialising — not by renaming (see `transformer/xml.js`,
`transformer/xml-parser.js`).

Example:

```
@aml version=1
<manifest name="APEX Sample App" id="com.apexend.sample" version="1.2.0" entry="src/main.ajs">
  <runtime version="1.0.0" engine="apex-runtime"/>
  <capabilities>
    <capability name="storage.read"/>
  </capabilities>
  <build minify=true obfuscate=false stripDebug=true>
    <target name="web"/>
  </build>
  <deployment provider="apex-cloud" access="private" autoDeploy=true/>
  <security signing=true requireSignature=true obfuscateSymbols=false/>
</manifest>
```

---

## 5. `.ajson` — APEX JSON

Canonical JSON document with a digest envelope:

```json
{"$apex":1,"data":{…},"digest":"sha256:<hex>","kind":"config"}
```

- Keys sorted (code-unit order), no insignificant whitespace, `undefined`
  dropped, non-finite numbers refused.
- `digest` is the SHA-256 of the canonical `data` serialisation; readers verify
  it.
- Project descriptors are normalised for production: `package.json` keeps only
  `name`, `version`, `type`, `main`, `module`, `exports`, `browser`,
  `dependencies`; `scripts`, `devDependencies`, lint/test config are removed and
  reported. `sourceMap`, `devtool`, `devServer` keys are removed.

Reference: `formats/ajson.js`.

---

## 6. `.dev` — APEX compiled-class (DEX) module

```
0   magic   8 bytes "APEXDEV\0"
8   version u16 (1)
10  flags   u16 bit0 = debug symbols stripped
12  metaLen u32
16  meta    UTF-8 JSON
    payload raw DEX bytes
```

`meta`:

```json
{ "formatVersion": 1, "dexVersion": "035", "module": "app/build/outputs/apk/debug/classes.dev",
  "appId": "com.example.app", "classes": ["Lcom/example/Main;"], "classCount": 1,
  "methodIds": 0, "fieldIds": 0, "debugSymbolsStripped": true,
  "sourceDigest": "sha256:…", "runtimeModule": "dex", "createdAt": "…" }
```

Building a `.dev` performs real work: DEX magic/version, declared file size,
Adler-32 checksum, SHA-1 signature, string/type/class table bounds, and class
descriptor extraction. Readers re-verify the payload digest. APK uploads are
opened (APK is a ZIP) and their `classes*.dex` entries are converted.

Execution is the native APEX Runtime's job; the JS reference runtime reports
`RUNTIME_MODULE_UNSUPPORTED` for `.dev` entries.

---

## 7. `.awasm` — APEX WebAssembly module

```
magic "APEXWASM" (8) | version u16 (1) | metaLen u32 | meta JSON | wasm bytes
```

Validation: `\0asm` magic, version 1, section framing (id ≤ 12, LEB128 sizes,
no trailing bytes), presence of a type section; `meta.sections` records every
section id/name/size. The payload is a valid module for `WebAssembly.instantiate`.

## 8. `.alib` — APEX native library

```
magic "APEXLIB\0" (8) | version u16 (1) | metaLen u32 | meta JSON | ELF bytes
```

Analysis: ELF magic/class/endianness, e_type must be ET_DYN/ET_REL/ET_EXEC,
machine mapped to `x86 | x86_64 | arm | aarch64 | mips | ppc | ppc64 | riscv`,
section table bounds checked and indexed. `meta.abi` = `elf-<class>-<arch>` so
the runtime can select a compatible library before `dlopen`.

---

## 9. Manifest schema

`apex.manifest.json` (authoring) or `apex.manifest.aml` (packaged form).
Search order: `apex.manifest.aml`, `apex.manifest.xml`, `apex.manifest.json`,
`apexend.json`, `apex.json`, `app.manifest.json`.

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | ≤ 80 chars |
| `id` | yes | reverse DNS, lowercase (`com.example.app`) |
| `version` | yes | semver |
| `entry` | yes | relative path inside the project |
| `runtime.version` | yes | numeric, e.g. `1.0.0` |
| `runtime.engine` | no | default `apex-runtime` |
| `capabilities[]` | no | must be from the allowlist |
| `dependencies[]` | no | `{ id, version }` |
| `build.targets[]` | no | `web, android, wasm, native, apex` |
| `build.minify/obfuscate/stripDebug/sourceMaps/include/exclude` | no | |
| `resources[]` | no | `{ path, type }` |
| `permissions` | no | capability grants must also be declared |
| `deployment` | no | `provider: apex-cloud`, `access: private|authenticated|public` |
| `security` | no | `signing`, `requireSignature`, `obfuscateSymbols`, `allowUnsignedRuntime` |

Validation is strict and error-listing; `security.exposeSources: true` is
rejected outright, and disabling signing produces an explicit warning recorded in
the build log. Missing manifests are generated from detection results and every
generated field is listed in `build.generatedFields`.

Capability allowlist: `storage.read`, `storage.write`, `network.fetch`,
`network.socket`, `device.camera`, `device.microphone`, `device.location`,
`device.notifications`, `device.filesystem`, `accounts.profile`,
`database.query`, `runtime.threads`, `runtime.native`.
