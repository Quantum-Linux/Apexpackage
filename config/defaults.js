/**
 * config/defaults.js — built-in defaults.
 *
 * Precedence (highest first): explicit overrides → environment variables →
 * these defaults. APEX CLOUD is the only cloud target; its URL is configurable
 * but the provider is not swappable.
 */
export const DEFAULTS = Object.freeze({
  server: {
    port: 8787,
    host: '0.0.0.0',
    publicUrl: 'http://localhost:8787',
    dataDir: './data',
    artifactDir: './artifacts',
    workDir: './var/builds',
  },
  cloud: {
    baseUrl: 'https://apex-cloud-0f5f.fly.dev',
    bucket: 'apex-packages',
    timeoutMs: 20000,
    retries: 3,
  },
  limits: {
    maxUploadBytes: 50 * 1024 * 1024,
    maxExtractedBytes: 200 * 1024 * 1024,
    maxFileCount: 20000,
    maxBuildMs: 5 * 60 * 1000,
    maxBuildMemoryMb: 512,
    allowDependencyInstall: false,
    network: 'deny',
  },
  auth: {
    tokenTtlSeconds: 86400,
    allowAnonymous: false,
    accountsTimeoutMs: 10000,
    accountsCacheTtlMs: 15000,
  },
  signing: {
    keyId: 'apex-package-dev',
  },
});
