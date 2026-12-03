/**
 * transformer/index.js — resource transformation registry.
 *
 * Every supported source extension maps to a transformer that either:
 *   - converts the file into a defined APEX format (.ajson, .AML, .awasm,
 *     .alib, .dev), or
 *   - compiles it into a production resource (minified CSS, rewritten HTML,
 *     hashed binary asset).
 *
 * Unsupported binaries are still packaged as opaque resources, but only when
 * they are in an allowed resource class; otherwise the build reports them.
 */
import path from 'node:path';
import { transformJson } from '../formats/ajson.js';
import { buildAwasm } from '../formats/awasm.js';
import { buildAlib } from '../formats/alib.js';
import { buildDev } from '../formats/dev.js';
import { xmlToAml } from './xml.js';
import { transformCss } from './css.js';
import { sha256Hex } from '../formats/binary.js';
import { FormatError } from '../formats/errors.js';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.avif']);
const FONT_EXT = new Set(['.ttf', '.otf', '.woff', '.woff2']);
const MEDIA_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.mov']);
const DATA_EXT = new Set(['.csv', '.txt', '.yaml', '.yml', '.toml', '.sql', '.bin']);
const HTML_EXT = new Set(['.html', '.htm']);

/**
 * @typedef {object} TransformResult
 * @property {boolean} handled
 * @property {string} kind 'module'|'resource'|'config'|'markup'|'wasm'|'native'|'dex'
 * @property {string} path packaged path
 * @property {Buffer} data
 * @property {Record<string, unknown>} meta
 * @property {string} [note]
 */

/**
 * @param {{ path: string, data: Buffer }} file
 * @param {{ appId: string, minify: boolean, stripDebug: boolean, log: (m: string) => void }} ctx
 * @returns {TransformResult}
 */
export function transformFile(file, ctx) {
  const ext = path.posix.extname(file.path).toLowerCase();
  const base = file.path.slice(0, file.path.length - ext.length);

  if (ext === '.json') {
    const result = transformJson(file.data, { fileName: file.path });
    return {
      handled: true,
      kind: 'config',
      path: `${base}.ajson`,
      data: Buffer.from(result.text, 'utf8'),
      meta: { originalPath: file.path, removedKeys: result.removedKeys, sourceBytes: file.data.length },
      note: `json → ajson${result.removedKeys.length ? ` (removed: ${result.removedKeys.join(', ')})` : ''}`,
    };
  }

  if (ext === '.xml' || ext === '.amlx') {
    const result = xmlToAml(file.data, { fileName: file.path });
    return {
      handled: true,
      kind: 'markup',
      path: `${base}.AML`,
      data: Buffer.from(result.text, 'utf8'),
      meta: { originalPath: file.path, rootElement: result.rootElement, elementCount: result.elementCount, sourceDigest: `sha256:${result.sourceDigest}` },
      note: `xml → AML (${result.elementCount} elements)`,
    };
  }

  if (ext === '.css') {
    const result = transformCss(file.data);
    const bytesSaved = result.originalBytes - result.bytes;
    return {
      handled: true,
      kind: 'resource',
      path: `resources/${base}.css`,
      data: Buffer.from(result.text, 'utf8'),
      meta: { originalPath: file.path, bytesSaved, type: 'style' },
      note: `css minified (${bytesSaved} bytes removed)`,
    };
  }

  if (ext === '.wasm') {
    const built = buildAwasm(file.data, { moduleName: file.path, appId: ctx.appId });
    return {
      handled: true,
      kind: 'wasm',
      path: `${base}.awasm`,
      data: built.buffer,
      meta: { originalPath: file.path, sections: built.info.sections, sourceDigest: built.info.sourceDigest },
      note: `wasm → awasm (${built.info.sections.length} sections validated)`,
    };
  }

  if (ext === '.so') {
    const built = buildAlib(file.data, { moduleName: file.path, appId: ctx.appId });
    return {
      handled: true,
      kind: 'native',
      path: `${base}.alib`,
      data: built.buffer,
      meta: { originalPath: file.path, arch: built.info.arch, elfClass: built.info.elfClass, abi: built.info.abi },
      note: `elf → alib (${built.info.arch}, ${built.info.elfClass}-bit)`,
    };
  }

  if (ext === '.dex') {
    const built = buildDev(file.data, { appId: ctx.appId, stripDebug: ctx.stripDebug, moduleName: file.path });
    return {
      handled: true,
      kind: 'dex',
      path: `${base}.dev`,
      data: built.buffer,
      meta: { originalPath: file.path, classes: built.info.classes?.length ?? 0, dexVersion: built.info.dexVersion },
      note: `dex → dev (${built.info.classes?.length ?? 0} classes)`,
    };
  }

  if (HTML_EXT.has(ext)) {
    const original = file.data.toString('utf8');
    const rewritten = rewriteHtml(original, file.path);
    return {
      handled: true,
      kind: 'resource',
      path: `resources/${base}.html`,
      data: Buffer.from(rewritten.text, 'utf8'),
      meta: { originalPath: file.path, type: 'document', rewrittenRefs: rewritten.rewrites },
      note: `html packaged (${rewritten.rewrites} local references rewritten)`,
    };
  }

  if (IMAGE_EXT.has(ext) || FONT_EXT.has(ext) || MEDIA_EXT.has(ext) || DATA_EXT.has(ext)) {
    const digest = sha256Hex(file.data);
    return {
      handled: true,
      kind: 'resource',
      path: ext === '.svg' ? `resources/${base}.svg` : `resources/${file.path}`,
      data: file.data,
      meta: {
        originalPath: file.path,
        type: IMAGE_EXT.has(ext) ? 'image' : FONT_EXT.has(ext) ? 'font' : MEDIA_EXT.has(ext) ? 'media' : 'data',
        digest: `sha256:${digest}`,
        bytes: file.data.length,
      },
      note: 'binary resource stored',
    };
  }

  if (ext === '' || ext === '.txt' || ext === '.md') {
    return {
      handled: false,
      kind: 'resource',
      path: `resources/${file.path}`,
      data: file.data,
      meta: { originalPath: file.path, type: 'text' },
      note: 'unclassified text resource',
    };
  }

  return { handled: false, kind: 'resource', path: file.path, data: file.data, meta: { originalPath: file.path }, note: 'unsupported extension' };
}

/**
 * Rewrite local asset references in an HTML document to packaged resource
 * paths, strip development-only scripts and source map comments.
 * @param {string} html
 * @param {string} filePath
 */
export function rewriteHtml(html, filePath) {
  let rewrites = 0;
  let out = html.replace(/^\s*<!--[\s\S]*?-->/gm, '').replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/(src|href)\s*=\s*["']([^"']+)["']/gi, (match, attr, url) => {
    if (/^(https?:|data:|mailto:|tel:|#|\/\/)/i.test(url)) return match;
    if (/live-?reload|webpack-dev-server|hot-update/i.test(url)) {
      rewrites++;
      return `${attr}=""`;
    }
    const dir = path.posix.dirname(filePath);
    const resolved = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, url.replace(/^\.?\//, '')));
    const ext = path.posix.extname(resolved).toLowerCase();
    if (ext === '.js' || ext === '.mjs') return `${attr}="apex:${resolved.replace(/\.(m?js)$/, '.ajs')}"`;
    if (ext === '.css') return `${attr}="resources/${resolved.replace(/\.css$/, '.css')}"`;
    rewrites++;
    return `${attr}="resources/${resolved}"`;
  });
  out = out.replace(/^\s*\/\/[#@]\s*sourceMappingURL=.*$/gm, '');
  return { text: out, rewrites };
}

/**
 * Throw a structured error for files that cannot be packaged.
 * @param {string} path
 * @param {string} reason
 */
export function unsupportedFile(path, reason) {
  throw new FormatError(`Cannot package ${path}: ${reason}`, 'UNSUPPORTED_FILE');
}
