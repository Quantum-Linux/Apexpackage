/**
 * formats/errors.js — error types shared by the format codecs.
 * Every error carries a machine readable `code` so the API can return stable
 * error payloads instead of leaking stack traces.
 */

export class FormatError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = 'FORMAT_INVALID') {
    super(message);
    this.name = 'FormatError';
    this.code = code;
  }
}

export class AmlError extends FormatError {
  /** @param {string} message */
  constructor(message) {
    super(message, 'AML_INVALID');
    this.name = 'AmlError';
  }
}

export class AjsonError extends FormatError {
  /** @param {string} message */
  constructor(message) {
    super(message, 'AJSON_INVALID');
    this.name = 'AjsonError';
  }
}

export class PackageError extends FormatError {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'PACKAGE_INVALID') {
    super(message, code);
    this.name = 'PackageError';
  }
}
