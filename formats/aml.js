/**
 * formats/aml.js — AML (APEX Manifest Language / APEX Markup Language).
 *
 * AML is a line oriented, deterministic markup format used inside .apex
 * packages for manifests and XML derived resources. It is *not* renamed XML:
 * it is parsed into a typed AST, validated, and re-serialised canonically, so
 * attributes are typed (string/number/boolean) and text nodes are explicit.
 *
 * Grammar (v1):
 *   document  := directive element
 *   directive := "@aml version=1"
 *   element   := open element* close | selfclose | text
 *   open      := "<" NAME attr* ">"
 *   selfclose := "<" NAME attr* "/>"
 *   close     := "</" NAME ">"
 *   text      := "#text " JSON-STRING
 *   attr      := NAME "=" (JSON-STRING | NUMBER | "true" | "false")
 *   NAME      := [A-Za-z_][A-Za-z0-9_.:-]*
 *
 * See docs/FORMATS.md for the normative specification.
 */
import { AmlError } from './errors.js';

export const AML_VERSION = 1;

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

/**
 * @typedef {object} AmlNode
 * @property {'element'} type
 * @property {string} name
 * @property {Record<string, string|number|boolean>} attrs
 * @property {AmlChild[]} children
 *
 * @typedef {object} AmlText
 * @property {'text'} type
 * @property {string} value
 *
 * @typedef {AmlNode|AmlText} AmlChild
 */

/**
 * Parse AML text into an AST.
 * @param {string} source
 * @returns {AmlNode} root element
 */
export function parseAml(source) {
  if (typeof source !== 'string') throw new AmlError('AML source must be a string');
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  let sawDirective = false;
  /** @type {{ node: AmlNode, line: number }[]} */
  const stack = [];
  /** @type {AmlNode|null} */
  let root = null;

  for (; index < lines.length; index++) {
    const raw = lines[index];
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;

    if (!sawDirective) {
      const m = /^@aml\s+version=(\d+)$/.exec(line);
      if (!m) throw new AmlError(`AML must start with "@aml version=1" (line ${index + 1})`);
      if (Number(m[1]) !== AML_VERSION) {
        throw new AmlError(`Unsupported AML version ${m[1]} (this parser implements v${AML_VERSION})`);
      }
      sawDirective = true;
      continue;
    }

    if (line.startsWith('</')) {
      const m = /^<\/\s*([A-Za-z_][A-Za-z0-9_.:-]*)\s*>$/.exec(line);
      if (!m) throw new AmlError(`Malformed closing tag (line ${index + 1}): ${line}`);
      const open = stack.pop();
      if (!open) throw new AmlError(`Unexpected closing tag </${m[1]}> (line ${index + 1})`);
      if (open.node.name !== m[1]) {
        throw new AmlError(`Closing tag </${m[1]}> does not match <${open.node.name}> opened on line ${open.line}`);
      }
      continue;
    }

    if (line.startsWith('#')) {
      const m = /^#text\s("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(line);
      if (!m) throw new AmlError(`Malformed text node (line ${index + 1}): ${line}`);
      const value = parseStringLiteral(m[1]);
      const parent = stack[stack.length - 1];
      if (!parent) throw new AmlError(`Text node outside of an element (line ${index + 1})`);
      parent.node.children.push({ type: 'text', value });
      continue;
    }

    if (line.startsWith('<')) {
      const selfClosing = /\/>$/.test(line);
      const inner = line.slice(1, selfClosing ? -2 : -1).trim();
      const { name, attrs } = parseOpenTag(inner, index + 1);
      /** @type {AmlNode} */
      const node = { type: 'element', name, attrs, children: [] };
      const parent = stack[stack.length - 1];
      if (parent) parent.node.children.push(node);
      else if (root) throw new AmlError(`Multiple root elements: <${node.name}> after <${root.name}> (line ${index + 1})`);
      else root = node;
      if (!selfClosing) stack.push({ node, line: index + 1 });
      continue;
    }

    throw new AmlError(`Unrecognised AML line ${index + 1}: ${line}`);
  }

  if (!sawDirective) throw new AmlError('Empty AML document (missing @aml directive)');
  if (stack.length) {
    const open = stack[stack.length - 1];
    throw new AmlError(`Unclosed element <${open.node.name}> opened on line ${open.line}`);
  }
  if (!root) throw new AmlError('AML document has no root element');
  return root;
}

/**
 * @param {string} inner
 * @param {number} line
 */
function parseOpenTag(inner, line) {
  const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(inner);
  if (!nameMatch) throw new AmlError(`Malformed tag name on line ${line}: <${inner}>`);
  const name = nameMatch[1];
  let rest = inner.slice(name.length).trim();
  /** @type {Record<string, string|number|boolean>} */
  const attrs = {};

  while (rest.length) {
    const m = /^([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*/.exec(rest);
    if (!m) throw new AmlError(`Malformed attribute list on line ${line}: ${rest}`);
    const attrName = m[1];
    rest = rest.slice(m[0].length);
    let value;
    if (rest[0] === '"' || rest[0] === "'") {
      const quote = rest[0];
      let i = 1;
      let out = '';
      let closed = false;
      for (; i < rest.length; i++) {
        const ch = rest[i];
        if (ch === '\\' && i + 1 < rest.length) {
          out += unescapeChar(rest[i + 1]);
          i++;
          continue;
        }
        if (ch === quote) {
          closed = true;
          i++;
          break;
        }
        out += ch;
      }
      if (!closed) throw new AmlError(`Unterminated attribute value for ${attrName} on line ${line}`);
      value = out;
      rest = rest.slice(i).trim();
    } else {
      const vm = /^([^\s]+)/.exec(rest);
      if (!vm) throw new AmlError(`Missing attribute value for ${attrName} on line ${line}`);
      const token = vm[1];
      rest = rest.slice(token.length).trim();
      if (token === 'true' || token === 'false') value = token === 'true';
      else if (/^-?\d+(\.\d+)?$/.test(token)) value = Number(token);
      else value = token;
    }
    if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
      throw new AmlError(`Duplicate attribute ${attrName} on line ${line}`);
    }
    attrs[attrName] = value;
  }
  if (!NAME_RE.test(name)) throw new AmlError(`Invalid element name "${name}" on line ${line}`);
  return { name, attrs };
}

/** @param {string} ch */
function unescapeChar(ch) {
  switch (ch) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    default:
      return ch;
  }
}

/** @param {string} literal */
function parseStringLiteral(literal) {
  const quote = literal[0];
  const body = literal.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && i + 1 < body.length) {
      out += unescapeChar(body[++i]);
      continue;
    }
    out += body[i];
  }
  if (literal[literal.length - 1] !== quote) throw new AmlError('Unterminated string literal in text node');
  return out;
}

/**
 * Serialise an AST back to canonical AML text (stable attribute ordering).
 * @param {AmlNode} root
 * @param {{ indent?: string }} [opts]
 */
export function stringifyAml(root, opts = {}) {
  const indent = opts.indent ?? '  ';
  const out = [`@aml version=${AML_VERSION}`];
  writeNode(root, 0);
  return out.join('\n') + '\n';

  /** @param {AmlNode} node @param {number} depth */
  function writeNode(node, depth) {
    const pad = indent.repeat(depth);
    const attrKeys = Object.keys(node.attrs).sort();
    const attrText = attrKeys.map((k) => ` ${k}=${renderAttr(node.attrs[k])}`).join('');
    const elementChildren = node.children.filter((c) => c.type === 'element');
    const hasText = node.children.some((c) => c.type === 'text');
    if (elementChildren.length === 0 && !hasText) {
      out.push(`${pad}<${node.name}${attrText}/>`);
      return;
    }
    out.push(`${pad}<${node.name}${attrText}>`);
    for (const child of node.children) {
      if (child.type === 'text') out.push(`${pad}${indent}#text ${JSON.stringify(child.value)}`);
      else writeNode(/** @type {AmlNode} */ (child), depth + 1);
    }
    out.push(`${pad}</${node.name}>`);
  }
}

/** @param {string|number|boolean} value */
function renderAttr(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

/**
 * Typed convenience helpers for building AML trees.
 * @param {string} name
 * @param {Record<string, string|number|boolean>} [attrs]
 * @param {AmlChild[]} [children]
 * @returns {AmlNode}
 */
export function amlElement(name, attrs = {}, children = []) {
  return { type: 'element', name, attrs, children };
}

/**
 * Convert an AML AST into plain JSON (useful for debugging and API responses).
 * @param {AmlChild} node
 */
export function amlToJson(node) {
  if (node.type === 'text') return node.value;
  /** @type {Record<string, unknown>} */
  const out = { ...node.attrs };
  for (const child of node.children) {
    if (child.type === 'text') {
      out.$text = [out.$text, child.value].filter(Boolean).join('\n');
      continue;
    }
    const key = child.name;
    const value = amlToJson(child);
    if (out[key] === undefined) out[key] = value;
    else if (Array.isArray(out[key])) /** @type {unknown[]} */ (out[key]).push(value);
    else out[key] = [out[key], value];
  }
  return out;
}
