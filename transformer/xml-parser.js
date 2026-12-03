/**
 * transformer/xml-parser.js — small non-validating XML parser.
 *
 * Parses the subset of XML used by application resources and Android manifests:
 * elements, attributes, text, CDATA, comments, processing instructions and the
 * predefined entities. It is deliberately strict about well-formedness so an
 * invalid document fails the build instead of producing a broken .AML file.
 */
import { FormatError } from '../formats/errors.js';

/**
 * @typedef {object} XmlNode
 * @property {string} name
 * @property {Record<string, string>} attrs
 * @property {Array<XmlNode|{ text: string }>} children
 */

/**
 * @param {string} source
 * @param {{ maxDepth?: number, maxNodes?: number }} [opts]
 * @returns {XmlNode}
 */
export function parseXml(source, opts = {}) {
  const maxDepth = opts.maxDepth ?? 256;
  const maxNodes = opts.maxNodes ?? 200000;
  const text = String(source).replace(/^\uFEFF/, '');
  let i = 0;
  let nodes = 0;

  /** @type {XmlNode} */
  const root = { name: '#document', attrs: {}, children: [] };
  /** @type {XmlNode[]} */
  const stack = [root];

  const fail = (/** @type {string} */ message) => {
    const line = text.slice(0, i).split('\n').length;
    throw new FormatError(`XML parse error at line ${line}: ${message}`, 'XML_INVALID');
  };

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      addText(text.slice(i));
      break;
    }
    if (lt > i) addText(text.slice(i, lt));
    i = lt;

    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) fail('unterminated comment');
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end === -1) fail('unterminated CDATA section');
      addText(text.slice(i + 9, end), true);
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end === -1) fail('unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!', i)) {
      // DOCTYPE and other declarations: skipped without entity expansion.
      const end = text.indexOf('>', i + 2);
      if (end === -1) fail('unterminated declaration');
      i = end + 1;
      continue;
    }
    if (text.startsWith('</', i)) {
      const end = text.indexOf('>', i + 2);
      if (end === -1) fail('unterminated closing tag');
      const name = text.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open === root) fail(`unexpected closing tag </${name}>`);
      else if (open.name !== name) fail(`closing tag </${name}> does not match <${open.name}>`);
      i = end + 1;
      continue;
    }

    // Opening tag.
    const end = findTagEnd(text, i + 1);
    if (end === -1) fail('unterminated start tag');
    const raw = text.slice(i + 1, end);
    const selfClosing = /\/\s*$/.test(raw);
    const body = selfClosing ? raw.replace(/\/\s*$/, '') : raw;
    const nameMatch = /^([A-Za-z_][\w.:-]*)/.exec(body.trim());
    if (!nameMatch) fail(`invalid tag name in <${body.slice(0, 40)}>`);
    const node = { name: nameMatch[1], attrs: parseAttrs(body.slice(nameMatch[0].length), fail), children: [] };
    nodes++;
    if (nodes > maxNodes) fail(`document exceeds ${maxNodes} nodes`);
    if (stack.length > maxDepth) fail(`document exceeds maximum nesting depth ${maxDepth}`);
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    i = end + 1;
  }

  if (stack.length > 1) fail(`unclosed element <${stack[stack.length - 1].name}>`);
  const elements = root.children.filter((c) => !('text' in c));
  if (elements.length !== 1) fail(`document must have exactly one root element (found ${elements.length})`);
  return /** @type {XmlNode} */ (elements[0]);

  /** @param {string} raw @param {boolean} [cdata] */
  function addText(raw, cdata = false) {
    const value = cdata ? raw : decodeEntities(raw);
    if (!value.trim()) return;
    stack[stack.length - 1].children.push({ text: value });
  }
}

/** @param {string} text @param {number} start */
function findTagEnd(text, start) {
  let i = start;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * @param {string} raw
 * @param {(m: string) => never} fail
 */
function parseAttrs(raw, fail) {
  /** @type {Record<string, string>} */
  const attrs = {};
  let rest = raw.trim();
  while (rest.length) {
    const m = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(rest);
    if (!m) {
      if (/^\s*$/.test(rest)) break;
      fail(`malformed attribute near "${rest.slice(0, 40)}"`);
    }
    const name = m[1];
    const value = decodeEntities(m[3] !== undefined ? m[3] : m[4]);
    if (Object.prototype.hasOwnProperty.call(attrs, name)) fail(`duplicate attribute "${name}"`);
    attrs[name] = value;
    rest = rest.slice(m[0].length).trim();
  }
  return attrs;
}

/** @param {string} s */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    /** @type {Record<string, string>} */
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return named[entity] ?? match;
  });
}
