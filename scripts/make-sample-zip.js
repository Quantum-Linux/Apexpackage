#!/usr/bin/env node
/**
 * scripts/make-sample-zip.js — build examples/sample-app.zip from the sample
 * project using APEX PACKAGE's own ZIP writer (deterministic output).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip } from '../formats/zip.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(root, 'examples/sample-app');
const output = path.join(root, 'examples/sample-app.zip');

/** @param {string} dir @param {string} [base] @returns {Array<{name:string,data:Buffer}>} */
function collect(dir, base = '') {
  /** @type {Array<{name:string,data:Buffer}>} */
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      entries.push(...collect(full, `${base}${name}/`));
      continue;
    }
    entries.push({ name: `sample-app/${base}${name}`, data: fs.readFileSync(full) });
  }
  return entries;
}

const entries = collect(sourceDir);
const zip = writeZip(entries, { deterministicTime: true });
fs.writeFileSync(output, zip);
console.log(`wrote ${path.relative(root, output)} (${entries.length} files, ${zip.length} bytes)`);
