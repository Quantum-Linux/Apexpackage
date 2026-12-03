/**
 * transformer/css.js — stylesheet compilation for production.
 *
 * Performs a token-aware minification (comments removed, whitespace collapsed,
 * redundant semicolons dropped) while preserving strings, url(...) contents and
 * @media prelude spacing. A naive regex minifier corrupts these, so the
 * scanner below tracks strings, parentheses and comments explicitly.
 */

/**
 * @param {string} css
 * @param {{ removeComments?: boolean }} [opts]
 */
export function minifyCss(css, opts = {}) {
  const removeComments = opts.removeComments !== false;
  let out = '';
  let i = 0;
  const n = css.length;
  let pendingSpace = false;

  const append = (s) => {
    if (!s) return;
    if (pendingSpace && out.length && !/[\s{(:;,>+~]$/.test(out) && !/^[\s)};,:>+~]/.test(s)) out += ' ';
    pendingSpace = false;
    out += s;
  };

  while (i < n) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const comment = css.slice(i, end === -1 ? n : end + 2);
      i = end === -1 ? n : end + 2;
      if (!removeComments || comment.startsWith('/*!')) out += comment;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = ch;
      while (j < n) {
        if (css[j] === '\\') {
          value += css[j] + (css[j + 1] ?? '');
          j += 2;
          continue;
        }
        value += css[j];
        if (css[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      append(value);
      i = j;
      continue;
    }
    if (ch === 'u' && /^url\(/i.test(css.slice(i, i + 4))) {
      const end = css.indexOf(')', i);
      const value = css.slice(i, end === -1 ? n : end + 1);
      append(value);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      i++;
      continue;
    }
    if (ch === ';' && (css[i + 1] === '}' || /^\s*}/.test(css.slice(i + 1, i + 3)))) {
      i++;
      continue; // trailing semicolon before } is redundant
    }
    append(ch);
    i++;
  }
  return out.trim();
}

/** @param {Buffer|string} input */
export function transformCss(input) {
  const source = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  const minified = minifyCss(source);
  return { text: minified, originalBytes: source.length, bytes: minified.length };
}
