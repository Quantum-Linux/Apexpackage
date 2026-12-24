/**
 * api/http.js — HTTP plumbing: body parsing, JSON responses, errors, static
 * files and a small rate limiter. No framework: the service ships as a single
 * dependency-free Node process so it runs identically on a server and in an
 * Android developer environment.
 */
import fs from 'node:fs';
import path from 'node:path';

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string,string>} [headers]
 */
export function sendJson(res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body, null, 2), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {Buffer} buffer
 * @param {Record<string,string>} headers
 */
export function sendBuffer(res, status, buffer, headers = {}) {
  res.writeHead(status, {
    'content-length': buffer.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(buffer);
}

/**
 * Read a request body with a hard size cap.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds the ${maxBytes} byte limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err) => reject(new ApiError(400, 'BODY_READ_ERROR', `Could not read request body: ${err.message}`)));
  });
}

/**
 * Minimal multipart/form-data parser (single level, binary safe).
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {Record<string, { filename?: string, contentType?: string, data: Buffer }>}
 */
export function parseMultipart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) throw new ApiError(400, 'MULTIPART_NO_BOUNDARY', 'multipart/form-data request is missing a boundary');
  const boundary = `--${match[1] ?? match[2]}`;
  const boundaryBuffer = Buffer.from(boundary, 'latin1');
  /** @type {Record<string, { filename?: string, contentType?: string, data: Buffer }>} */
  const fields = {};

  let position = body.indexOf(boundaryBuffer);
  if (position === -1) throw new ApiError(400, 'MULTIPART_EMPTY', 'multipart body contains no parts');

  while (position !== -1) {
    let start = position + boundaryBuffer.length;
    // Terminal boundary
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    if (body.subarray(start, start + 2).toString('latin1') === '\r\n') start += 2;
    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), start);
    if (headerEnd === -1) break;
    const headers = body.subarray(start, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const nextBoundary = body.indexOf(boundaryBuffer, dataStart);
    if (nextBoundary === -1) break;
    let dataEnd = nextBoundary;
    if (body.subarray(dataEnd - 2, dataEnd).toString('latin1') === '\r\n') dataEnd -= 2;
    const data = Buffer.from(body.subarray(dataStart, dataEnd));

    const nameMatch = /name="([^"]*)"/i.exec(headers);
    const filenameMatch = /filename="([^"]*)"/i.exec(headers);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    if (nameMatch) {
      fields[nameMatch[1]] = {
        filename: filenameMatch ? filenameMatch[1] : undefined,
        contentType: typeMatch ? typeMatch[1].trim() : undefined,
        data,
      };
    }
    position = nextBoundary;
  }
  return fields;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {{ maxBytes: number }} opts
 * @returns {Promise<{ fields: Record<string, any>, files: Record<string, { filename: string, data: Buffer, contentType?: string }> }>}
 */
export async function parseRequest(req, opts) {
  const contentType = String(req.headers['content-type'] ?? '');
  const body = await readBody(req, opts.maxBytes);
  /** @type {Record<string, any>} */
  const fields = {};
  /** @type {Record<string, { filename: string, data: Buffer, contentType?: string }>} */
  const files = {};

  if (contentType.includes('multipart/form-data')) {
    const parsed = parseMultipart(body, contentType);
    for (const [name, part] of Object.entries(parsed)) {
      if (part.filename) files[name] = { filename: part.filename, data: part.data, contentType: part.contentType };
      else fields[name] = part.data.toString('utf8');
    }
    return { fields, files };
  }
  if (contentType.includes('application/json')) {
    if (body.length === 0) return { fields, files };
    try {
      const parsed = JSON.parse(body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') throw new Error('body must be an object');
      return { fields: parsed, files };
    } catch (err) {
      throw new ApiError(400, 'INVALID_JSON', `Request body is not valid JSON: ${(err && /** @type {Error} */ (err).message) || err}`);
    }
  }
  if (contentType.includes('application/zip') || contentType.includes('application/octet-stream')) {
    return { fields: {}, files: { file: { filename: 'upload.zip', data: body, contentType } } };
  }
  if (body.length && contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(body.toString('utf8'));
    for (const [k, v] of params) fields[k] = v;
    return { fields, files };
  }
  return { fields, files };
}

const MIME = /** @type {Record<string,string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
});

/**
 * Serve a file from a directory, refusing traversal.
 * @param {string} dir
 * @param {string} requestPath
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean} whether the file was served
 */
export function serveStatic(dir, requestPath, res) {
  const rel = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
  const resolved = path.resolve(dir, rel);
  const root = path.resolve(dir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return false;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;
  const ext = path.extname(resolved).toLowerCase();
  const data = fs.readFileSync(resolved);
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': data.length,
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=60',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(data);
  return true;
}

/**
 * Fixed-window in-memory rate limiter.
 */
export class RateLimiter {
  /** @param {{ windowMs: number, max: number }} opts */
  constructor(opts) {
    this.windowMs = opts.windowMs;
    this.max = opts.max;
    /** @type {Map<string, { count: number, resetAt: number }>} */
    this.buckets = new Map();
  }
  /** @param {string} key @returns {{ allowed: boolean, remaining: number, resetAt: number }} */
  check(key) {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt < now) {
      const resetAt = now + this.windowMs;
      this.buckets.set(key, { count: 1, resetAt });
      return { allowed: true, remaining: this.max - 1, resetAt };
    }
    bucket.count++;
    if (this.buckets.size > 5000) this.buckets.clear();
    return { allowed: bucket.count <= this.max, remaining: Math.max(0, this.max - bucket.count), resetAt: bucket.resetAt };
  }
}

/** @param {import('node:http').IncomingMessage} req */
export function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}
