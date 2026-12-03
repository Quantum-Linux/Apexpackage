/**
 * manifest/validator.js — strict manifest validation.
 *
 * Validation is intentionally unforgiving: an invalid manifest stops the build
 * with a structured error list instead of quietly producing a package with
 * degraded security settings.
 */
import { CAPABILITIES, TARGETS, ACCESS_LEVELS } from './schema.js';
import { validateManifestShape } from './schema-contract.js';

/**
 * @typedef {object} ValidationIssue
 * @property {string} path dotted path of the offending field
 * @property {string} code
 * @property {string} message
 */

/**
 * @param {Record<string, any>} manifest normalised manifest
 * @returns {{ valid: boolean, errors: ValidationIssue[], warnings: ValidationIssue[] }}
 */
export function validateManifest(manifest) {
  /** @type {ValidationIssue[]} */
  const errors = [];
  /** @type {ValidationIssue[]} */
  const warnings = [];

  /** @param {string} path @param {string} code @param {string} message */
  const error = (path, code, message) => errors.push({ path, code, message });
  /** @param {string} path @param {string} code @param {string} message */
  const warn = (path, code, message) => warnings.push({ path, code, message });

  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, errors: [{ path: '', code: 'MANIFEST_NOT_OBJECT', message: 'Manifest must be an object' }], warnings };
  }

  if (!manifest.name) error('name', 'REQUIRED', 'Manifest "name" is required');
  else if (typeof manifest.name !== 'string' || manifest.name.length > 80) error('name', 'INVALID', 'Manifest "name" must be a string of at most 80 characters');

  const idPattern = /^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*)+$/;
  if (!manifest.id) error('id', 'REQUIRED', 'Manifest "id" is required (reverse-DNS, e.g. com.example.app)');
  else if (!idPattern.test(String(manifest.id))) {
    error('id', 'INVALID_ID', `Application id "${manifest.id}" must be reverse-DNS: lowercase segments separated by dots (e.g. com.example.app)`);
  }

  if (!manifest.version) error('version', 'REQUIRED', 'Manifest "version" is required');
  else if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(manifest.version))) {
    error('version', 'INVALID_VERSION', `Version "${manifest.version}" must be semver (MAJOR.MINOR.PATCH)`);
  }

  if (!manifest.entry) error('entry', 'REQUIRED', 'Manifest "entry" (entry point) is required');
  else if (typeof manifest.entry !== 'string' || manifest.entry.includes('..') || manifest.entry.startsWith('/')) {
    error('entry', 'INVALID_ENTRY', 'Manifest "entry" must be a relative path inside the project');
  }

  if (!manifest.runtime?.version) error('runtime.version', 'REQUIRED', 'Manifest "runtime.version" is required');
  else if (!/^\d+(\.\d+){0,2}$/.test(String(manifest.runtime.version))) {
    error('runtime.version', 'INVALID', 'runtime.version must be numeric, e.g. 1.0.0');
  }

  const caps = manifest.capabilities ?? [];
  if (!Array.isArray(caps)) error('capabilities', 'INVALID', 'capabilities must be an array');
  else {
    for (const cap of caps) {
      if (!CAPABILITIES.includes(cap)) {
        error('capabilities', 'UNKNOWN_CAPABILITY', `Unknown capability "${cap}". Known capabilities: ${CAPABILITIES.join(', ')}`);
      }
    }
  }

  const permCaps = manifest.permissions?.capabilities ?? [];
  if (!Array.isArray(permCaps)) error('permissions.capabilities', 'INVALID', 'permissions.capabilities must be an array');
  else {
    for (const cap of permCaps) {
      if (!CAPABILITIES.includes(cap)) {
        error('permissions.capabilities', 'UNKNOWN_CAPABILITY', `Unknown capability "${cap}" in permissions`);
      }
      if (!caps.includes(cap)) {
        error('permissions.capabilities', 'PERMISSION_NOT_DECLARED', `Capability "${cap}" is granted in permissions but not declared in capabilities`);
      }
    }
  }

  for (const dep of manifest.dependencies ?? []) {
    if (!dep?.id) error('dependencies', 'INVALID_DEPENDENCY', 'Each dependency needs an "id"');
    else if (!/^[a-z0-9][a-z0-9._-]*$/i.test(String(dep.id))) error('dependencies', 'INVALID_DEPENDENCY', `Dependency id "${dep.id}" is not valid`);
  }

  const targets = manifest.build?.targets ?? [];
  if (!Array.isArray(targets)) error('build.targets', 'INVALID', 'build.targets must be an array');
  else {
    for (const t of targets) {
      if (!TARGETS.includes(t)) error('build.targets', 'UNKNOWN_TARGET', `Unknown compilation target "${t}". Supported: ${TARGETS.join(', ')}`);
    }
  }

  for (const res of manifest.resources ?? []) {
    if (!res?.path) error('resources', 'INVALID_RESOURCE', 'Each resource needs a "path"');
    else if (res.path.includes('..')) error('resources', 'UNSAFE_RESOURCE_PATH', `Resource path "${res.path}" escapes the project directory`);
  }

  const access = manifest.deployment?.access;
  if (access && !ACCESS_LEVELS.includes(access)) {
    error('deployment.access', 'INVALID_ACCESS', `deployment.access must be one of: ${ACCESS_LEVELS.join(', ')}`);
  }
  if (manifest.deployment?.provider && manifest.deployment.provider !== 'apex-cloud') {
    warn('deployment.provider', 'NON_APEX_PROVIDER', `deployment.provider "${manifest.deployment.provider}" is not APEX CLOUD; APEX PACKAGE only deploys to APEX CLOUD`);
  }

  if (manifest.security?.exposeSources === true) {
    error('security.exposeSources', 'UNSAFE_SECURITY_SETTING', 'security.exposeSources is not permitted: production packages must not ship original sources');
  }
  if (manifest.security?.signing === false) {
    warn('security.signing', 'UNSIGNED_PACKAGE', 'signing is disabled — the produced .apex will fail runtime signature verification unless the runtime allows unsigned packages');
  }
  if (manifest.security?.requireSignature === false) {
    warn('security.requireSignature', 'IGNORED', 'requireSignature=false is ignored: APEX CLOUD package endpoints always require a signed package');
  }
  if (caps.includes('runtime.native') && !(targets.includes('native') || targets.includes('android'))) {
    warn('capabilities', 'UNUSED_NATIVE', 'runtime.native capability declared without a native/android target');
  }

  // Structural contract from apex-manifest.schema.json. A path already reported
  // semantically keeps its precise code; the schema covers everything the
  // semantic checks do not enumerate.
  for (const issue of validateManifestShape(manifest)) {
    if (errors.some((e) => e.path === issue.path)) continue;
    errors.push({ path: issue.path, code: issue.code, message: issue.message });
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Assert validity, throwing a structured error usable by the API layer.
 * @param {Record<string, any>} manifest
 */
export function assertValidManifest(manifest) {
  const result = validateManifest(manifest);
  if (!result.valid) {
    const err = new Error(
      `APEX manifest validation failed (${result.errors.length} error${result.errors.length === 1 ? '' : 's'}): ` +
        result.errors.map((e) => `${e.path}: ${e.message}`).join('; ')
    );
    // @ts-expect-error custom fields
    err.code = 'MANIFEST_INVALID';
    // @ts-expect-error custom fields
    err.issues = result.errors;
    // @ts-expect-error custom fields
    err.warnings = result.warnings;
    throw err;
  }
  return result;
}
