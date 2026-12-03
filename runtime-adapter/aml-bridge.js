/**
 * runtime-adapter/aml-bridge.js — reads the manifest stored inside a package.
 *
 * The manifest travels as AML. The runtime parses it back into the plain object
 * shape used for capability and compatibility decisions, and the same parser is
 * exported for tooling.
 */
import { parseAml, amlToJson } from '../formats/aml.js';
import { amlToManifestObject } from '../manifest/index.js';
import { normalizeManifest } from '../manifest/schema.js';

/**
 * @param {string} amlText
 * @returns {ReturnType<typeof normalizeManifest>}
 */
export function readAml(amlText) {
  const root = parseAml(amlText);
  const loose = amlToManifestObject(root);
  return normalizeManifest(loose);
}

/**
 * Full AST form for inspection endpoints.
 * @param {string} amlText
 */
export function readAmlTree(amlText) {
  const root = parseAml(amlText);
  return amlToJson(root);
}

export { parseAml };
