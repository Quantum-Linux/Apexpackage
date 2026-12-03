/**
 * security/sanitizer.js — production file selection.
 *
 * Decides which files are development-only and must never reach a shipped
 * .apex package. Rules are explicit and reported, so the build log states
 * exactly what was excluded and why.
 */

/** Directory names that are never shipped. */
export const EXCLUDED_DIRS = Object.freeze([
  'node_modules',
  '.git',
  '.github',
  '.gitlab',
  '.svn',
  '.hg',
  '.gradle',
  '.idea',
  '.vscode',
  '.vs',
  'build',
  'dist',
  'out',
  'target',
  'coverage',
  '.nyc_output',
  '__pycache__',
  '.cache',
  '.parcel-cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.expo',
  '.dart_tool',
  'android/.gradle',
  'Pods',
  'vendor',
  'test',
  'tests',
  '__tests__',
  'e2e',
  'cypress',
  'docs',
  '.freebuff',
]);

/** File names that are never shipped. */
export const EXCLUDED_FILES = Object.freeze([
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.test',
  '.envrc',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.json',
  '.prettierrc',
  '.prettierrc.json',
  'babel.config.js',
  'webpack.config.js',
  'rollup.config.js',
  'vite.config.js',
  'vite.config.ts',
  'tsconfig.json',
  'jest.config.js',
  'karma.conf.js',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'Makefile',
  'gradlew',
  'gradlew.bat',
  'local.properties',
  'keystore.properties',
  '.DS_Store',
  'Thumbs.db',
  'yarn.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'npm-debug.log',
]);

/** Extension patterns that are never shipped. */
export const EXCLUDED_EXTENSIONS = Object.freeze([
  '.map',
  '.md',
  '.mdx',
  '.log',
  '.pem',
  '.key',
  '.p12',
  '.jks',
  '.keystore',
  '.tsbuildinfo',
  '.orig',
  '.rej',
  '.swp',
  '.tmp',
  '.bak',
  '.pyc',
  '.class',
]);

/** Sensitive filenames that must be reported even though they are excluded. */
export const SENSITIVE_NAMES = Object.freeze([
  '.env',
  '.env.local',
  '.env.production',
  'id_rsa',
  'id_ed25519',
  'keystore.jks',
  'credentials.json',
  'service-account.json',
]);

/**
 * @param {string} filePath normalised POSIX path
 * @returns {{ exclude: boolean, reason?: string }}
 */
export function classifyPath(filePath) {
  const segments = filePath.split('/');
  const base = segments[segments.length - 1];
  const lowerBase = base.toLowerCase();

  for (const dir of EXCLUDED_DIRS) {
    const dirSegments = dir.split('/');
    if (segments.length > 1 && segments.slice(0, -1).some((seg, i) => segments.slice(i, i + dirSegments.length).join('/') === dir && segments.length > i + dirSegments.length)) {
      return { exclude: true, reason: `development directory "${dir}"` };
    }
    if (segments.slice(0, -1).includes(dir)) return { exclude: true, reason: `development directory "${dir}"` };
  }

  if (EXCLUDED_FILES.some((f) => f.toLowerCase() === lowerBase)) {
    return { exclude: true, reason: 'development/environment file' };
  }
  // .env.* variants
  if (lowerBase === '.env' || lowerBase.startsWith('.env.')) {
    return { exclude: true, reason: 'environment file (may contain secrets)' };
  }
  const ext = lowerBase.includes('.') ? `.${lowerBase.split('.').pop()}` : '';
  if (EXCLUDED_EXTENSIONS.includes(ext)) {
    return { exclude: true, reason: `development artifact extension "${ext}"` };
  }
  if (lowerBase.endsWith('.min.js.map') || lowerBase.endsWith('.d.ts')) {
    return { exclude: true, reason: 'type/build metadata' };
  }
  return { exclude: false };
}

/**
 * Apply exclude/include overrides from the manifest.
 * @param {string} filePath
 * @param {{ include?: string[], exclude?: string[] }} [rules]
 */
export function matchesManifestRules(filePath, rules = {}) {
  const globs = (list) => (list ?? []).filter(Boolean);
  const toRegex = (glob) => {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '§§').replace(/\*/g, '[^/]*').replace(/§§/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`);
  };
  for (const glob of globs(rules.exclude)) {
    if (toRegex(glob).test(filePath)) return { exclude: true, reason: `manifest build.exclude "${glob}"` };
  }
  for (const glob of globs(rules.include)) {
    if (toRegex(glob).test(filePath)) return { exclude: false };
  }
  return null;
}

/**
 * Partition a list of project paths into production and excluded sets.
 * @param {string[]} paths
 * @param {{ include?: string[], exclude?: string[] }} [rules]
 */
export function partitionProjectFiles(paths, rules = {}) {
  const kept = [];
  /** @type {Array<{ path: string, reason: string }>} */
  const excluded = [];
  for (const p of paths) {
    const override = matchesManifestRules(p, rules);
    if (override) {
      if (override.exclude) excluded.push({ path: p, reason: override.reason });
      else kept.push(p);
      continue;
    }
    const verdict = classifyPath(p);
    if (verdict.exclude) excluded.push({ path: p, reason: verdict.reason ?? 'excluded' });
    else kept.push(p);
  }
  return { kept, excluded };
}

/**
 * Strip sourceMappingURL comments and debug artifacts from text bundles.
 * @param {string} code
 */
export function stripSourceMapReferences(code) {
  return code
    .replace(/^\s*\/\/[#@]\s*sourceMappingURL=.*$/gm, '')
    .replace(/^\s*\/\*[#@]\s*sourceMappingURL=.*?\*\/\s*$/gm, '')
    .replace(/^\s*\/\/#\s*sourceURL=.*$/gm, '');
}
