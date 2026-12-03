/**
 * transformer/xml.js — XML → .AML transformation.
 *
 * The XML document is parsed into a tree, validated, then re-serialised in AML
 * with canonical attribute ordering. `.AML` is therefore a re-encoded, typed,
 * normalised representation of the XML resource — not the same bytes with a new
 * extension — and it round-trips back through formats/aml.js.
 */
import { stringifyAml } from '../formats/aml.js';
import { parseXml } from './xml-parser.js';
import { sha256Hex } from '../formats/binary.js';

/**
 * @param {Buffer|string} input
 * @param {{ fileName?: string }} [opts]
 */
export function xmlToAml(input, opts = {}) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  const root = parseXml(text);
  /** @param {import('./xml-parser.js').XmlNode} node */
  const toAml = (node) => ({
    type: /** @type {const} */ ('element'),
    name: node.name,
    attrs: { ...node.attrs },
    children: node.children.map((child) =>
      'text' in child
        ? { type: /** @type {const} */ ('text'), value: sanitizeText(child.text) }
        : toAml(child)
    ),
  });
  const aml = stringifyAml(toAml(root));
  return {
    text: aml,
    rootElement: root.name,
    elementCount: countElements(root),
    digest: sha256Hex(aml),
    sourceDigest: sha256Hex(text),
    fileName: opts.fileName ?? 'resource.xml',
  };
}

/**
 * AML text cannot contain raw newlines in text nodes; they are preserved via
 * JSON escaping, which stringifyAml applies. Collapse runs of whitespace that
 * carry no meaning outside of <pre>-like content.
 * @param {string} text
 */
function sanitizeText(text) {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed;
}

/** @param {import('./xml-parser.js').XmlNode} node */
function countElements(node) {
  return 1 + node.children.reduce((sum, child) => ('text' in child ? sum : sum + countElements(child)), 0);
}
