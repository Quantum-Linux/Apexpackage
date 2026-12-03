/**
 * compiler/errors.js — build/compile error types.
 * Codes are stable API surface: the dashboard and CLI map them to hints.
 */

export class BuildError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {{ details?: Record<string, unknown>, hint?: string, file?: string }} [opts]
   */
  constructor(message, code, opts = {}) {
    super(message);
    this.name = 'BuildError';
    this.code = code;
    this.details = opts.details ?? {};
    this.hint = opts.hint;
    this.file = opts.file;
  }
}

export class CompilerUnavailableError extends BuildError {
  /**
   * @param {string} language
   * @param {string} reason
   * @param {{ missing?: string[], hint?: string }} [opts]
   */
  constructor(language, reason, opts = {}) {
    super(reason, 'COMPILER_UNAVAILABLE', {
      details: { language, missing: opts.missing ?? [] },
      hint: opts.hint,
    });
    this.name = 'CompilerUnavailableError';
    this.language = language;
  }
}

export class UnsupportedProjectError extends BuildError {
  /** @param {string} message @param {{ hint?: string }} [opts] */
  constructor(message, opts = {}) {
    super(message, 'UNSUPPORTED_PROJECT', { hint: opts.hint });
    this.name = 'UnsupportedProjectError';
  }
}
