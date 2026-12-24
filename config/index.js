/**
 * config/index.js — configuration resolution.
 *
 * Precedence: explicit overrides > environment variables > config/defaults.js
 * > built-in fallbacks. EPX CLOUD stays the only cloud target; the URL is
 * configurable but the provider is not swappable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from './defaults.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Load .env from the project root when present (no dependency on dotenv).
 * Existing process.env values always win.
 * @param {string} [root]
 */
export function loadEnvFile(root = ROOT) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return {};
  const loaded = {};
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    loaded[key] = value;
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return loaded;
}

/** @param {string|undefined} value @param {boolean} fallback */
function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

/** @param {string|undefined} value @param {number} fallback */
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * @typedef {object} ApexConfig
 * @property {string} root
 * @property {{ port: number, host: string, publicUrl: string, dataDir: string, artifactDir: string, workDir: string }} server
 * @property {{ baseUrl: string, token: string, apiKey: string, email: string, password: string, bucket: string, timeoutMs: number, retries: number }} cloud
 * @property {{ maxUploadBytes: number, maxExtractedBytes: number, maxFileCount: number, maxBuildMs: number, maxBuildMemoryMb: number, allowDependencyInstall: boolean, network: 'deny'|'allow' }} limits
 * @property {{ jwtSecret: string, apiSecret: string, accountsUrl: string, accountsJwksUrl: string, tokenTtlSeconds: number, allowAnonymous: boolean }} auth
 * @property {{ privateKeyPem: string|null, keyId: string, keysDir: string }} signing
 * @property {boolean} isTest
 */

/**
 * @param {Record<string, string|undefined>} [env]
 * @param {Partial<ApexConfig>} [overrides]
 * @returns {ApexConfig}
 */
export function loadConfig(env = process.env, overrides = {}) {
  const dataDir = path.resolve(ROOT, env.APEX_DATA_DIR ?? DEFAULTS.server.dataDir);
  const base = {
    root: ROOT,
    server: {
      port: num(env.APEX_PORT ?? env.PORT, DEFAULTS.server.port),
      host: env.APEX_HOST ?? env.HOST ?? DEFAULTS.server.host,
      publicUrl: (env.APEX_PUBLIC_URL ?? `http://localhost:${num(env.APEX_PORT, DEFAULTS.server.port)}`).replace(/\/$/, ''),
      dataDir,
      artifactDir: path.resolve(ROOT, env.APEX_ARTIFACT_DIR ?? DEFAULTS.server.artifactDir),
      workDir: path.resolve(ROOT, env.APEX_WORK_DIR ?? DEFAULTS.server.workDir),
    },
    cloud: {
      baseUrl: (env.APEX_CLOUD_URL ?? DEFAULTS.cloud.baseUrl).replace(/\/$/, ''),
      token: env.APEX_CLOUD_TOKEN ?? '',
      apiKey: env.APEX_PACKAGE_KEY ?? env.APEX_CLOUD_API_KEY ?? '',
      email: env.APEX_CLOUD_EMAIL ?? '',
      password: env.APEX_CLOUD_PASSWORD ?? '',
      bucket: env.APEX_CLOUD_BUCKET ?? DEFAULTS.cloud.bucket,
      timeoutMs: num(env.APEX_CLOUD_TIMEOUT_MS, DEFAULTS.cloud.timeoutMs),
      retries: num(env.APEX_CLOUD_RETRIES, DEFAULTS.cloud.retries),
    },
    limits: {
      maxUploadBytes: num(env.APEX_MAX_UPLOAD_BYTES, DEFAULTS.limits.maxUploadBytes),
      maxExtractedBytes: num(env.APEX_MAX_EXTRACTED_BYTES, DEFAULTS.limits.maxExtractedBytes),
      maxFileCount: num(env.APEX_MAX_FILE_COUNT, DEFAULTS.limits.maxFileCount),
      maxBuildMs: num(env.APEX_MAX_BUILD_MS, DEFAULTS.limits.maxBuildMs),
      maxBuildMemoryMb: num(env.APEX_MAX_BUILD_MEMORY_MB, DEFAULTS.limits.maxBuildMemoryMb),
      allowDependencyInstall: bool(env.APEX_ALLOW_DEPENDENCY_INSTALL, DEFAULTS.limits.allowDependencyInstall),
      network: env.APEX_BUILD_NETWORK === 'allow' ? 'allow' : DEFAULTS.limits.network,
    },
    auth: {
      jwtSecret: env.APEX_JWT_SECRET ?? 'apex-package-insecure-default-change-me',
      apiSecret: (env.APEX_API_SECRET ?? '').trim(),
      accountsUrl: env.APEX_ACCOUNTS_URL ?? '',
      accountsJwksUrl: env.APEX_ACCOUNTS_JWKS_URL ?? '',
      accountsAudience: env.APEX_ACCOUNTS_AUDIENCE ?? '',
      accountsIssuer: env.APEX_ACCOUNTS_ISSUER ?? '',
      accountsTimeoutMs: num(env.APEX_ACCOUNTS_TIMEOUT_MS, DEFAULTS.auth.accountsTimeoutMs),
      accountsCacheTtlMs: num(env.APEX_ACCOUNTS_CACHE_TTL_MS, DEFAULTS.auth.accountsCacheTtlMs),
      tokenTtlSeconds: num(env.APEX_TOKEN_TTL_SECONDS, DEFAULTS.auth.tokenTtlSeconds),
      allowAnonymous: bool(env.APEX_ALLOW_ANONYMOUS, DEFAULTS.auth.allowAnonymous),
    },
    signing: {
      privateKeyPem: env.APEX_SIGNING_KEY?.replace(/\\n/g, '\n') || null,
      keyId: env.APEX_SIGNING_KEY_ID ?? DEFAULTS.signing.keyId,
      keysDir: path.resolve(ROOT, env.APEX_KEYS_DIR ?? './config/keys'),
    },
    isTest: env.NODE_ENV === 'test',
  };
  return deepMerge(base, overrides);
}

/** @param {any} base @param {any} extra */
function deepMerge(base, extra) {
  if (!extra) return base;
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) base[k] = deepMerge({ ...(base[k] ?? {}) }, v);
    else if (v !== undefined) base[k] = v;
  }
  return base;
}

export { ROOT };
