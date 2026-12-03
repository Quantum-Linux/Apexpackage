/**
 * compiler/js-tokenizer.js — a small, correct-enough JavaScript scanner.
 *
 * Used for two real transformations:
 *   - conservative minification: comment removal + intra-line whitespace
 *     collapsing while preserving line breaks (so ASI semantics never change),
 *   - module linking: locating `require("<specifier>")` string arguments.
 *
 * This is a tokenizer, not a parser: it understands strings, template
 * literals, comments and regex-vs-division context, which is what these two
 * transformations actually require.
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

/**
 * @typedef {{ type: 'comment'|'string'|'template'|'regex'|'code'|'whitespace'|'newline', value: string, start: number, end: number }} Token
 */

/**
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenizeJs(source) {
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  const n = source.length;
  let lastSignificant = '';

  /** @param {Token['type']} type @param {number} start @param {number} end */
  const push = (type, start, end) => {
    const value = source.slice(start, end);
    tokens.push({ type, value, start, end });
    if (type !== 'whitespace' && type !== 'newline' && type !== 'comment') lastSignificant = value;
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      while (i < n && source[i] !== '\n') i++;
      push('comment', start, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      push('comment', start, i);
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      const start = i;
      if (ch === '\r' && next === '\n') i += 2;
      else i++;
      push('newline', start, i);
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      const start = i;
      while (i < n && /[ \t\f\v]/.test(source[i])) i++;
      push('whitespace', start, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        if (source[i] === '\n') break; // unterminated string; stop at EOL
        i++;
      }
      push('string', start, i);
      continue;
    }
    if (ch === '`') {
      const start = i;
      i++;
      let depth = 0;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (depth === 0 && source[i] === '`') {
          i++;
          break;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          depth++;
          i += 2;
          continue;
        }
        if (depth > 0 && source[i] === '}') {
          depth--;
          i++;
          continue;
        }
        i++;
      }
      push('template', start, i);
      continue;
    }
    if (ch === '/' && regexAllowed(lastSignificant)) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i++;
          break;
        } else if (c === '\n') break;
        i++;
      }
      while (i < n && /[a-z]/i.test(source[i])) i++; // flags
      push('regex', start, i);
      continue;
    }

    // Identifiers, keywords and numbers are batched into one token so callers
    // can reason about names (`require`, `import`, `from`).
    const start = i;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i++;
      push('code', start, i);
      continue;
    }
    // Operator runs (===, =>, &&, ...) stay together for readability; single
    // punctuation characters are emitted individually.
    if (/[=!<>+\-*%&|^~?:]/.test(ch)) {
      while (i < n && /[=!<>+\-*%&|^~?:]/.test(source[i]) && i - start < 3) i++;
      push('code', start, i);
      continue;
    }
    i++;
    push('code', start, i);
  }
  return tokens;
}

/** @param {string} lastSignificant */
function regexAllowed(lastSignificant) {
  if (!lastSignificant) return true;
  if (REGEX_PRECEDING_KEYWORDS.has(lastSignificant)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(lastSignificant)) return false; // identifier: division
  if (/^[)\]}'"]$/.test(lastSignificant)) return false; // after expression: division
  if (lastSignificant === '++' || lastSignificant === '--') return false;
  return true;
}

/**
 * Conservative minification: remove comments, collapse horizontal whitespace,
 * preserve every line break (so automatic semicolon insertion is untouched).
 * @param {string} source
 * @param {{ keepComments?: boolean }} [opts]
 */
export function minifyJs(source, opts = {}) {
  const tokens = tokenizeJs(source);
  /** @type {string[]} */
  const out = [];
  for (const token of tokens) {
    if (token.type === 'comment') {
      if (opts.keepComments && token.value.startsWith('/*!')) out.push(token.value);
      continue;
    }
    if (token.type === 'whitespace') {
      const prev = out[out.length - 1] ?? '';
      if (prev === '' || /\s$/.test(prev)) continue;
      out.push(' ');
      continue;
    }
    if (token.type === 'newline') {
      out.push('\n');
      continue;
    }
    out.push(token.value);
  }
  // Collapse trailing spaces before newlines and repeated blank lines.
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Collect `require("specifier")` / `import ... from "specifier"` targets.
 * @param {string} source
 * @returns {Array<{ specifier: string, kind: 'require'|'import' }>}
 */
export function collectModuleSpecifiers(source) {
  const tokens = tokenizeJs(source).filter((t) => t.type !== 'comment' && t.type !== 'whitespace' && t.type !== 'newline');
  /** @type {Array<{ specifier: string, kind: 'require'|'import' }>} */
  const found = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'code') continue;
    if (tok.value === 'require' && tokens[i + 1]?.value === '(' && tokens[i + 2]?.type === 'string' && tokens[i + 3]?.value === ')') {
      found.push({ specifier: unquote(tokens[i + 2].value), kind: 'require' });
    }
    if ((tok.value === 'from' || tok.value === 'import') && tokens[i + 1]?.type === 'string') {
      found.push({ specifier: unquote(tokens[i + 1].value), kind: 'import' });
    }
  }
  return found;
}

/**
 * Rewrite module specifiers in place, returning the transformed source plus
 * the replacements applied. Only string literals are touched.
 * @param {string} source
 * @param {(specifier: string) => string|null} mapper return null to keep as-is
 * @returns {{ code: string, replacements: Array<{ from: string, to: string }> }}
 */
export function rewriteModuleSpecifiers(source, mapper) {
  const tokens = tokenizeJs(source);
  /** @type {Array<{ from: string, to: string }>} */
  const replacements = [];
  let out = '';
  let cursor = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'string') continue;
    const prev = previousSignificant(tokens, i);
    const isSpecifier = prev === '(' && previousSignificant(tokens, i - 1) === 'require' ? true : prev === 'from' || prev === 'import';
    if (!isSpecifier) continue;
    const original = unquote(tok.value);
    const mapped = mapper(original);
    if (!mapped || mapped === original) continue;
    out += source.slice(cursor, tok.start) + JSON.stringify(mapped);
    cursor = tok.end;
    replacements.push({ from: original, to: mapped });
  }
  out += source.slice(cursor);
  return { code: out, replacements };
}

/**
 * @param {Token[]} tokens
 * @param {number} index
 */
function previousSignificant(tokens, index) {
  for (let i = index - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.type === 'comment' || t.type === 'whitespace' || t.type === 'newline') continue;
    return t.value;
  }
  return '';
}

/** @param {string} literal */
function unquote(literal) {
  return literal.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}
