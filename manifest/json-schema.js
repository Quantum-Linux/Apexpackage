/**
 * manifest/json-schema.js — a small, dependency-free JSON Schema evaluator.
 *
 * APEX PACKAGE ships the manifest contract as a real JSON Schema document
 * (`apex-manifest.schema.json`, draft 2020-12) rather than as prose plus a
 * hand-written checker, so the published schema and the build gate cannot
 * drift apart. This evaluator implements the subset the contract uses:
 *
 *   type, required, properties, additionalProperties (boolean),
 *   pattern, enum, const, minLength, maxLength, minimum, maximum,
 *   items, uniqueItems
 *
 * Unsupported keywords are ignored deliberately: an unknown keyword must not
 * silently make a manifest invalid. `$schema`/`$id`/`title`/`description` are
 * annotations only.
 */

/**
 * @typedef {object} SchemaIssue
 * @property {string} path dotted path of the offending value
 * @property {string} code
 * @property {string} message
 */

/**
 * @param {unknown} value
 * @param {Record<string, any>} schema
 * @param {string} [rootPath]
 * @returns {SchemaIssue[]}
 */
export function validateAgainstSchema(value, schema, rootPath = '') {
  /** @type {SchemaIssue[]} */
  const issues = [];
  walk(value, schema, rootPath, issues);
  return issues;
}

/**
 * @param {unknown} value
 * @param {Record<string, any>} schema
 * @param {string} path
 * @param {SchemaIssue[]} issues
 */
function walk(value, schema, path, issues) {
  if (!schema || typeof schema !== 'object') return;
  const at = path || '(root)';

  if ('const' in schema && value !== schema.const) {
    issues.push({ path, code: 'SCHEMA_CONST', message: `${at} must equal ${JSON.stringify(schema.const)}` });
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(/** @type {any} */ (value))) {
    issues.push({ path, code: 'SCHEMA_ENUM', message: `${at} must be one of: ${schema.enum.join(', ')}` });
    return;
  }
  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    issues.push({ path, code: 'SCHEMA_TYPE', message: `${at} must be of type ${[].concat(schema.type).join(' or ')}` });
    return;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, code: 'SCHEMA_MIN_LENGTH', message: `${at} must be at least ${schema.minLength} characters` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, code: 'SCHEMA_MAX_LENGTH', message: `${at} must be at most ${schema.maxLength} characters` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      issues.push({ path, code: 'SCHEMA_PATTERN', message: `${at} does not match ${schema.pattern}` });
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, code: 'SCHEMA_MINIMUM', message: `${at} must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, code: 'SCHEMA_MAXIMUM', message: `${at} must be <= ${schema.maximum}` });
    }
  }

  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      value.forEach((item, index) => walk(item, schema.items, `${path}[${index}]`, issues));
    }
    if (schema.uniqueItems === true) {
      const seen = new Set();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) issues.push({ path, code: 'SCHEMA_UNIQUE_ITEMS', message: `${at} must not contain duplicate items` });
        seen.add(key);
      }
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({ path, code: 'SCHEMA_MIN_ITEMS', message: `${at} must contain at least ${schema.minItems} item(s)` });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({ path, code: 'SCHEMA_MAX_ITEMS', message: `${at} must contain at most ${schema.maxItems} item(s)` });
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const object = /** @type {Record<string, unknown>} */ (value);
    for (const key of schema.required ?? []) {
      if (object[key] === undefined || object[key] === null) {
        issues.push({ path: path ? `${path}.${key}` : key, code: 'SCHEMA_REQUIRED', message: `${path ? `${path}.` : ''}${key} is required` });
      }
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (object[key] === undefined) continue;
      walk(object[key], /** @type {Record<string, any>} */ (childSchema), path ? `${path}.${key}` : key, issues);
    }
    if (schema.additionalProperties === false) {
      const known = new Set(Object.keys(schema.properties ?? {}));
      for (const key of Object.keys(object)) {
        if (!known.has(key)) issues.push({ path: path ? `${path}.${key}` : key, code: 'SCHEMA_ADDITIONAL_PROPERTY', message: `Unexpected property "${key}"` });
      }
    }
  }
}

/**
 * @param {unknown} value
 * @param {string|string[]} type
 */
function matchesType(value, type) {
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => {
    switch (t) {
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number' && Number.isFinite(value);
      case 'integer':
        return Number.isInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value);
      case 'object':
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
      case 'null':
        return value === null;
      default:
        return true;
    }
  });
}
