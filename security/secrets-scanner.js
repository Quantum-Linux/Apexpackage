/**
 * security/secrets-scanner.js — detects credentials in project files.
 *
 * The build fails when a high-confidence secret is found in a file that would
 * be shipped. Low-confidence hits are surfaced as build warnings. Detection is
 * deliberately conservative: it looks for well known credential shapes and for
 * committed private keys, not for every long string.
 */

/** @type {Array<{ id: string, severity: 'error'|'warning', pattern: RegExp, description: string }>} */
export const SECRET_RULES = [
  { id: 'private-key', severity: 'error', pattern: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, description: 'private key material' },
  { id: 'aws-access-key', severity: 'error', pattern: /\bAKIA[0-9A-Z]{16}\b/, description: 'AWS access key id' },
  { id: 'github-token', severity: 'error', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, description: 'GitHub token' },
  { id: 'openai-key', severity: 'error', pattern: /\bsk-[A-Za-z0-9]{32,}\b/, description: 'OpenAI/Freebuff style API key' },
  { id: 'google-api-key', severity: 'error', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, description: 'Google API key' },
  { id: 'slack-token', severity: 'error', pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, description: 'Slack token' },
  { id: 'jwt', severity: 'warning', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, description: 'JSON Web Token' },
  { id: 'db-url-password', severity: 'warning', pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/]+:[^\s@/]{6,}@/, description: 'database URL with embedded password' },
  { id: 'generic-secret-assignment', severity: 'warning', pattern: /\b(?:api[_-]?secret|secret[_-]?key|client[_-]?secret|access[_-]?token)\b\s*[:=]\s*["'][^"'\s]{16,}["']/i, description: 'hard-coded secret assignment' },
];

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.ajson', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.html', '.htm', '.css', '.env', '.sh', '.java', '.kt', '.kts', '.gradle', '.properties', '.txt', '.md', '.sql', '.py',
]);

/**
 * @param {Buffer|string} content
 * @returns {Array<{ rule: string, severity: 'error'|'warning', description: string, sample: string }>}
 */
export function scanText(content) {
  const text = typeof content === 'string' ? content : content.toString('utf8');
  const hits = [];
  for (const rule of SECRET_RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index - 0);
    hits.push({
      rule: rule.id,
      severity: rule.severity,
      description: rule.description,
      // Never echo the secret itself: show only the first 6 characters.
      sample: maskSecret(match[0].slice(start, start + match[0].length)),
    });
  }
  return hits;
}

/** @param {string} s */
function maskSecret(s) {
  const visible = s.slice(0, 6).replace(/[A-Za-z0-9]/g, (c) => c);
  return `${visible}…(${s.length} chars)`;
}

/**
 * Scan a project file map.
 * @param {Map<string, Buffer>|Array<{ path: string, data: Buffer }>} files
 * @param {{ maxFiles?: number, maxBytesPerFile?: number }} [opts]
 * @returns {{ findings: Array<{ path: string, rule: string, severity: string, description: string, sample: string }>, errors: number, warnings: number }}
 */
export function scanProject(files, opts = {}) {
  const map = files instanceof Map ? files : new Map(files.map((f) => [f.path, f.data]));
  const maxFiles = opts.maxFiles ?? 5000;
  const maxBytes = opts.maxBytesPerFile ?? 2 * 1024 * 1024;
  const findings = [];
  let scanned = 0;

  for (const [path, data] of map) {
    if (scanned >= maxFiles) break;
    const ext = path.includes('.') ? `.${path.split('.').pop().toLowerCase()}` : '';
    if (!TEXT_EXTENSIONS.has(ext) && !path.toLowerCase().startsWith('.env')) continue;
    if (data.length > maxBytes) continue;
    if (looksBinary(data)) continue;
    scanned++;
    for (const hit of scanText(data)) findings.push({ path, ...hit });
  }

  return {
    findings,
    errors: findings.filter((f) => f.severity === 'error').length,
    warnings: findings.filter((f) => f.severity === 'warning').length,
  };
}

/** @param {Buffer} buf */
function looksBinary(buf) {
  const limit = Math.min(buf.length, 512);
  for (let i = 0; i < limit; i++) if (buf[i] === 0) return true;
  return false;
}
