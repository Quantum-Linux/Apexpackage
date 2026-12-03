/**
 * manifest/schema-contract.js — the published APEX Manifest JSON Schema.
 *
 * The schema file (`apex-manifest.schema.json`) is the normative contract; this
 * module loads it once and exposes a checker used by the validator, so the
 * published document and the build gate are the same definition.
 */
import fs from 'node:fs';
import { validateAgainstSchema } from './json-schema.js';

/** @type {Record<string, any>} */
export const APEX_MANIFEST_SCHEMA = JSON.parse(
  fs.readFileSync(new URL('./apex-manifest.schema.json', import.meta.url), 'utf8')
);

export const APEX_MANIFEST_SCHEMA_ID = APEX_MANIFEST_SCHEMA.$id;

/**
 * Structural issues for a (normalised) manifest.
 * @param {unknown} manifest
 * @returns {{ path: string, code: string, message: string }[]}
 */
export function validateManifestShape(manifest) {
  return validateAgainstSchema(manifest, APEX_MANIFEST_SCHEMA);
}
