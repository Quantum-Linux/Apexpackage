#!/usr/bin/env node
/**
 * bin/apex-package.js — command line interface.
 *
 * Commands:
 *   serve                        start the API + dashboard
 *   keys generate [--force]      create an Ed25519 signing key
 *   detect <project.zip>         run detection only
 *   build <project.zip>          full pipeline, offline (no cloud upload)
 *   inspect <package.apx>       print package structure
 *   verify <package.apx>        verify integrity + signature
 *   extract <package.apx> <dir> extract package contents
 *   runtime <package.apx>       execute a package with the APEX Runtime
 *   cloud                        probe APEX CLOUD capabilities
 *   mcp                          show the AI / MCP connection details
 *   users create <email> <pass>  create a local account
 *   apikey create <email>        issue an API key
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { loadEnvFile, loadConfig } from '../config/index.js';
import { validateArchive, extractEntries, readProjectDirectory, detectRootPrefix } from '../security/archive-guard.js';
import { detectProject } from '../detector/index.js';
import { loadManifest, manifestToAml } from '../manifest/index.js';
import { getCompiler } from '../compiler/registry.js';
import { buildApexPackage } from '../packager/apex-writer.js';
import { readApexPackage, inspectPackage, extractPackageEntries } from '../packager/apex-reader.js';
import { loadSigningKey, generateSigningKey, resolveTrustedKey } from '../signing/keys.js';
import { createApexCloudAdapter } from '../cloud-adapter/index.js';
import { loadApexApp, executeApexApp } from '../runtime-adapter/index.js';
import { resolveLimits, describeLimits } from '../build-engine/limits.js';
import { partitionProjectFiles } from '../security/sanitizer.js';
import { scanProject } from '../security/secrets-scanner.js';
import { startServer } from '../api/server.js';
import { FileStore } from '../storage/file-store.js';
import { AuthService } from '../api/auth.js';
import { MCP_TOOL_NAMES } from '../mcp/tools.js';

loadEnvFile();
const config = loadConfig();
const [command, ...args] = process.argv.slice(2);

const HELP = `APEX PACKAGE — automatic compilation, packaging and deployment

Usage: apex-package <command> [options]

  serve                          start API + developer dashboard
  setup [--serve]                one-command setup: .env, signing key, data dirs
  keys generate [--force]        generate the Ed25519 signing key
  detect <project.zip>           analyse a project (no build)
  build <project.zip> [--out f] [--download dir]  build and sign a .apx
  sign <project.zip> [--out f] [--download dir]   alias for build (signs, optional copy)
  inspect <package.apx>         show package structure
  verify <package.apx>          verify integrity + signature
  extract <package.apx> <dir>   extract a package
  runtime <package.apx>         execute a package in APEX Runtime
  cloud                          probe APEX CLOUD capabilities
  mcp                            show AI / MCP connection details
  storage                        probe configured storage backend (apex/cloudflare/custom/local)
  users create <email> <password>
  apikey create <email> [name]
  formats                        list supported formats and pipelines

Environment: see .env.example (APEX_CLOUD_URL, APEX_CLOUD_TOKEN, limits, signing).
`;

async function main() {
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      console.log(HELP);
      return;
    case 'serve':
      await serve();
      return;
    case 'setup':
      return setupCommand(args);
    case 'keys':
      return generateKeys();
    case 'detect':
      return detectCommand(args[0]);
    case 'build':
      return buildCommand(args);
    case 'sign':
      return buildCommand(args, { sign: true });
    case 'inspect':
      return inspectCommand(args[0]);
    case 'verify':
      return verifyCommand(args[0]);
    case 'extract':
      return extractCommand(args[0], args[1]);
    case 'runtime':
      return runtimeCommand(args[0]);
    case 'cloud':
      return cloudCommand();
    case 'mcp':
      return mcpCommand();
    case 'storage':
      return storageCommand();
    case 'users':
      return usersCommand(args);
    case 'apikey':
      return apiKeyCommand(args);
    case 'formats':
      return formatsCommand();
    default:
      console.error(`Unknown command "${command}"\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

async function setupCommand(argv) {
  for (const dir of [config.server.dataDir, config.server.artifactDir, config.server.workDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  console.log('APEX PACKAGE setup');
  console.log(`  data dir     : ${config.server.dataDir}`);
  console.log(`  artifacts    : ${config.server.artifactDir}`);
  console.log(`  work dir     : ${config.server.workDir}`);

  const envPath = path.join(config.root, '.env');
  if (!fs.existsSync(envPath)) {
    const example = path.join(config.root, '.env.example');
    if (fs.existsSync(example)) {
      fs.copyFileSync(example, envPath);
      console.log('  .env         : created from .env.example');
    } else {
      console.log('  .env         : missing (.env.example not found)');
    }
  } else {
    console.log('  .env         : already present');
  }

  if (config.signing.privateKeyPem) {
    console.log('  signing key  : from APEX_SIGNING_KEY');
  } else {
    const keyPath = path.join(config.signing.keysDir, 'signing-key.pem');
    if (fs.existsSync(keyPath)) {
      console.log('  signing key  : already present');
    } else {
      try {
        const result = generateSigningKey(config.signing.keysDir);
        console.log(`  signing key  : created (${result.keyId})`);
      } catch (err) {
        console.log(`  signing key  : could not create (${(err && err.message) || err})`);
      }
    }
  }

  sayNext();
  if (argv.includes('--serve')) return serve();
  return undefined;
}

function sayNext() {
  console.log('');
  console.log('Next:');
  console.log(`  node bin/apex-package.js serve    # dashboard on http://localhost:${config.server.port}/`);
  console.log('  node bin/apex-package.js --help');
}

async function serve() {
  const limits = resolveLimits(config.limits);
  console.log(`APEX PACKAGE v1.0.0`);
  console.log(`signing key id: ${config.signing.keyId}`);
  console.log(`build limits: ${JSON.stringify(describeLimits(limits))}`);
  const { server, ctx } = await startServer({ config });
  const shutdown = (signal) => {
    console.log(`\n[apex-package] ${signal} received, shutting down`);
    ctx.engine.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function generateKeys() {
  const force = args.includes('--force');
  try {
    const result = generateSigningKey(config.signing.keysDir, { overwrite: force });
    console.log(`Ed25519 signing key created`);
    console.log(`  key id : ${result.keyId}`);
    console.log(`  private: ${path.relative(config.root, result.privateKeyPath)}`);
    console.log(`  public : ${path.relative(config.root, result.publicKeyPath)}`);
    console.log(`Keep the private key out of version control (config/keys/ is gitignored).`);
  } catch (err) {
    console.error((err && err.message) || err);
    process.exitCode = 1;
  }
}

function readProjectFromZip(zipPath) {
  if (!zipPath) throw new Error('A project ZIP path is required');
  const buffer = fs.readFileSync(zipPath);
  const limits = resolveLimits(config.limits);
  const validated = validateArchive(buffer, { maxFiles: limits.maxFileCount, maxTotalBytes: limits.maxExtractedBytes });
  const prefix = detectRootPrefix(validated.entries.map((e) => e.path));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-cli-'));
  extractEntries(validated.entries, tmp, { stripPrefix: prefix });
  const files = readProjectDirectory(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
  return { files, buffer, validated };
}

function detectCommand(zipPath) {
  const { files, validated } = readProjectFromZip(zipPath);
  const detection = detectProject(files);
  const manifest = loadManifest(files, {
    fallbackInfo: { name: path.basename(zipPath ?? 'app', '.zip'), language: detection.language, entry: detection.entryCandidate, targets: detection.targets },
  });
  const partitioned = partitionProjectFiles([...files.keys()], manifest.manifest?.build);
  const secrets = scanProject(files);
  console.log(
    JSON.stringify(
      {
        archive: { files: validated.stats.files, bytes: validated.stats.bytes },
        detection: {
          language: detection.language,
          pipeline: detection.pipeline,
          confidence: Number(detection.confidence.toFixed(3)),
          targets: detection.targets,
          entryCandidate: detection.entryCandidate,
          evidence: detection.evidence,
          alternatives: detection.alternatives,
        },
        manifest: {
          source: manifest.source,
          path: manifest.sourcePath,
          generatedFields: manifest.generatedFields,
          validation: manifest.validation,
        },
        files: { production: partitioned.kept.length, excluded: partitioned.excluded.length },
        secretScan: { errors: secrets.errors, warnings: secrets.warnings },
        compilerAvailability: (() => {
          try {
            return getCompiler(detection.pipeline[0]).availability();
          } catch (err) {
            return { available: false, reason: (err && err.message) || String(err) };
          }
        })(),
      },
      null,
      2
    )
  );
}

/**
 * Parse `build`/`sign` arguments without mistaking an option value for the ZIP.
 * @param {string[]} argv
 */
function parseBuildArgs(argv) {
  const positional = [];
  let output = null;
  let download = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') { output = argv[i + 1] ?? null; i += 1; continue; }
    if (arg === '--download') { download = argv[i + 1] ?? null; i += 1; continue; }
    if (arg.startsWith('--')) continue;
    positional.push(arg);
  }
  return { zipPath: positional[0] ?? null, output, download };
}

async function buildCommand(argv, options = {}) {
  const { zipPath, output, download } = parseBuildArgs(argv);
  const verb = options.sign ? 'sign' : 'build';
  if (!zipPath) {
    console.error(`Usage: apex-package ${verb} <project.zip> [--out package.apx] [--download dir]`);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(zipPath)) {
    console.error(`Project ZIP not found: ${zipPath}`);
    process.exitCode = 1;
    return;
  }
  const { buildLocal } = await import('../build-engine/local-build.js');
  const result = await buildLocal({ zipPath, output, config, log: (line) => console.log(line) });
  console.log(`\nPackage: ${result.packageId}`);
  console.log(`  artifact : ${result.artifactPath}`);
  console.log(`  bytes    : ${result.artifactBytes}`);
  console.log(`  digest   : ${result.fileDigest}`);
  console.log(`  entry    : ${result.header.entry}`);
  console.log(`  signed   : ${result.signing ? `yes (${result.signing.keyId})` : 'no'}`);
  console.log(`  language : ${result.detection.language} (${result.compiler})`);
  console.log(`  entries  : ${result.entries.length}`);
  if (download) {
    const dir = path.resolve(download);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, path.basename(result.artifactPath));
    fs.copyFileSync(result.artifactPath, target);
    console.log(`  download : ${target}`);
    if (result.sourceBundlePath && fs.existsSync(result.sourceBundlePath)) {
      const bundleName = path.basename(target).replace(/\.apx$/i, '.source-bundle.json');
      fs.copyFileSync(result.sourceBundlePath, path.join(dir, bundleName));
      console.log(`  bundle   : ${path.join(dir, bundleName)}`);
    }
  }
}

function inspectCommand(file) {
  if (!file) throw new Error('Usage: apex-package inspect <package.apx>');
  const info = inspectPackage(fs.readFileSync(file));
  console.log(JSON.stringify(info, null, 2));
}

function verifyCommand(file) {
  if (!file) throw new Error('Usage: apex-package verify <package.apx>');
  const buffer = fs.readFileSync(file);
  const trustedKeys = collectTrustedKeys();
  const pkg = readApexPackage(buffer);
  const signature = pkg.verification.signature;
  const trustedKey = signature.keyId ? resolveTrustedKey(signature.keyId, { keysDir: config.signing.keysDir, trustedKeys }) : null;
  const rechecked = trustedKey
    ? readApexPackage(buffer, { trustedKeys: { [trustedKey.keyId]: trustedKey.publicKeyPem } })
    : null;
  const result = {
    packageId: pkg.header.packageId,
    appId: pkg.header.appId,
    version: pkg.header.appVersion,
    integrity: pkg.verification.integrity ? 'ok' : 'failed',
    signature: signature.valid ? 'valid' : `invalid (${signature.reason})`,
    trusted: rechecked?.verification.signature.trusted ?? false,
    keyId: signature.keyId,
    algorithm: 'ed25519',
    entries: pkg.entries.length,
    bytes: buffer.length,
  };
  console.log(JSON.stringify(result, null, 2));
  if (!signature.valid || !pkg.verification.integrity) process.exitCode = 2;
}

function collectTrustedKeys() {
  const dir = config.signing.keysDir;
  /** @type {Record<string,string>} */
  const keys = {};
  if (!fs.existsSync(dir)) return keys;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.pub.pem')) continue;
    const pem = fs.readFileSync(path.join(dir, file), 'utf8');
    const metaPath = path.join(dir, 'signing-key.json');
    let keyId = file.replace('.pub.pem', '');
    if (fs.existsSync(metaPath)) {
      try {
        keyId = JSON.parse(fs.readFileSync(metaPath, 'utf8')).keyId ?? keyId;
      } catch {
        /* keep filename */
      }
    }
    keys[keyId] = pem;
  }
  return keys;
}

function extractCommand(file, dir) {
  if (!file || !dir) throw new Error('Usage: apex-package extract <package.apx> <dir>');
  const pkg = readApexPackage(fs.readFileSync(file));
  const entries = extractPackageEntries(pkg);
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  for (const [entryPath, data] of entries) {
    const dest = path.resolve(root, entryPath);
    if (!dest.startsWith(root + path.sep)) throw new Error(`Refusing unsafe extraction: ${entryPath}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  fs.writeFileSync(path.join(root, 'manifest.AML'), pkg.manifestAml);
  console.log(`Extracted ${entries.size} entries to ${root}`);
}

async function runtimeCommand(file) {
  if (!file) throw new Error('Usage: apex-package runtime <package.apx>');
  const resolvedFile = path.resolve(file);
  const dir = path.dirname(resolvedFile);
  const base = path.basename(resolvedFile).replace(/\.apx$/i, '');
  const candidates = [
    path.join(dir, `${base}.source-bundle.json`),
    path.join(dir, 'source-bundle.json'),
  ];
  const bundlePath = candidates.find((p) => fs.existsSync(p));
  const sourceBundle = bundlePath ? fs.readFileSync(bundlePath) : undefined;
  const app = await loadApexApp({ buffer: fs.readFileSync(resolvedFile), trustedKeys: collectTrustedKeys(), sourceBundle });
  const run = executeApexApp(app, { grant: [...(app.manifest.capabilities ?? []), 'network.fetch'] });
  console.log(
    JSON.stringify(
      { app: { id: app.pkg.header.appId, version: app.pkg.header.appVersion, entry: app.entry }, verification: app.verification, run },
      null,
      2
    )
  );
  if (!run.ok) process.exitCode = 3;
}

async function cloudCommand() {
  const adapter = createApexCloudAdapter(config, { log: (m) => console.log(m) });
  const caps = await adapter.probe({ force: true });
  console.log(JSON.stringify(caps, null, 2));
}

function mcpCommand() {
  const endpoint = `${config.server.publicUrl}/mcp`;
  const configured = Boolean(config.auth.apiSecret);
  console.log('APEX PACKAGE — AI / MCP connection');
  console.log(`  endpoint : ${endpoint}`);
  console.log(`  auth     : ${configured ? 'APEX_API_SECRET is set (use it as Authorization: Bearer <secret>)' : 'APEX_API_SECRET is not set — set it in apex-menu → API settings, or use an API key from the dashboard'}`);
  console.log('  tools    : ' + MCP_TOOL_NAMES.join(', '));
  console.log('  stdio    : node bin/apex-mcp.js with APEX_MCP_URL and APEX_API_SECRET');
  console.log('  config   :');
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          'apex-package': {
            command: 'node',
            args: [path.join(config.root, 'bin/apex-mcp.js')],
            env: { APEX_MCP_URL: endpoint, APEX_API_SECRET: '<API secret or API key>' },
          },
        },
      },
      null,
      2
    )
  );
}

async function storageCommand() {
  const { createStorageRouter } = await import('../cloud-adapter/storage-router.js');
  const router = createStorageRouter(config, { log: (m) => console.log(m) });
  const probe = await router.probe();
  console.log(JSON.stringify({ provider: router.provider, configured: router.isConfigured(), ...probe }, null, 2));
}

async function usersCommand(argv) {
  const [sub, email, password] = argv;
  if (sub !== 'create' || !email || !password) throw new Error('Usage: apex-package users create <email> <password>');
  const store = new FileStore({ dir: config.server.dataDir });
  const auth = new AuthService({ store, config });
  const result = await auth.register(email, password);
  console.log(`Created account ${result.user.email} (${result.user.id})`);
}

async function apiKeyCommand(argv) {
  const [sub, email, name] = argv;
  if (sub !== 'create' || !email) throw new Error('Usage: apex-package apikey create <email> [name]');
  const store = new FileStore({ dir: config.server.dataDir });
  const auth = new AuthService({ store, config });
  const user = store.find('users', (/** @type {any} */ u) => u.email === email.toLowerCase())[0];
  if (!user) throw new Error(`No account for ${email}`);
  const created = await auth.createApiKey(user.id, name ?? 'cli');
  console.log(`API key created for ${email}:`);
  console.log(`  ${created.key}`);
  console.log('Store it now: only its hash is kept on the server.');
}

function formatsCommand() {
  const rows = [
    ['source', 'apex format', 'transform'],
    ['.js / .mjs / .cjs', '.ajs', 'tokenised, comment-stripped, minified, module-linked, optionally obfuscated'],
    ['.ts / .tsx', '.ats', 'TypeScript compiler type-erasure → linked CommonJS payload'],
    ['.json', '.ajson', 'canonical JSON + digest envelope, dev keys removed'],
    ['.xml', '.AML', 'parsed to a tree, re-serialised as typed AML'],
    ['.wasm', '.awasm', 'validated sections + APEX container'],
    ['.so', '.alib', 'ELF analysis (arch/ABI) + APEX container'],
    ['.dex / .apk', '.dev', 'DEX validated, classes indexed, APEX container'],
    ['.css', 'resources/*.css', 'token-aware minification'],
    ['.html', 'resources/*.html', 'asset reference rewriting, dev script removal'],
    ['all', '.apx', 'binary package: header + TOC + manifest + payload + integrity + signature'],
  ];
  for (const [a, b, c] of rows) console.log(`${a.padEnd(18)} → ${b.padEnd(22)} ${c}`);
}

main().catch((err) => {
  console.error(`error: ${(err && err.message) || err}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
