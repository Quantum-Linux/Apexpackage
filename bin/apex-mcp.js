#!/usr/bin/env node
/**
 * bin/apex-mcp.js — stdio bridge for AI clients that do not support HTTP MCP.
 *
 * Reads newline-delimited JSON-RPC 2.0 messages from stdin, forwards each one
 * to the APEX PACKAGE MCP endpoint (POST /mcp), and writes the JSON-RPC reply
 * to stdout. Stdout carries only MCP messages; logs go to stderr.
 *
 * Configuration (environment or the project .env file):
 *   APEX_MCP_URL      full MCP endpoint URL (default: <APEX_PUBLIC_URL or
 *                     http://localhost:<APEX_PORT>/mcp)
 *   APEX_API_SECRET   API secret set in `apex-menu` → API settings (or use an
 *                     API key from the dashboard in the same variable)
 */
import readline from 'node:readline';
import { loadEnvFile } from '../config/index.js';

loadEnvFile();

function endpoint() {
  if (process.env.APEX_MCP_URL) return process.env.APEX_MCP_URL.replace(/\/$/, '');
  const port = process.env.APEX_PORT || '8787';
  const base = (process.env.APEX_PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
  return `${base}/mcp`;
}

const url = endpoint();
const secret = (process.env.APEX_API_SECRET || process.env.APEX_API_KEY || '').trim();
if (!secret) {
  process.stderr.write('[apex-mcp] APEX_API_SECRET is not set. Set it in .env or the environment (apex-menu -> API settings).\n');
}

/** @param {string} line */
async function forward(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    return;
  }
  const id = Array.isArray(parsed) ? null : parsed?.id ?? null;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(secret ? { authorization: `Bearer ${secret}`, 'x-api-key': secret } : {}),
      },
      body: line,
    });
    const text = await response.text();
    if (response.status === 202 || response.status === 204 || !text) return; // notification accepted
    if (!response.ok) {
      process.stderr.write(`[apex-mcp] HTTP ${response.status}: ${text.slice(0, 300)}\n`);
      // If the server returned a JSON-RPC error body, pass it through unchanged.
      try {
        const body = JSON.parse(text);
        if (body && body.jsonrpc === '2.0') {
          process.stdout.write(`${text.replace(/\s+/g, ' ')}\n`);
          return;
        }
      } catch {
        /* fall through */
      }
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `APEX PACKAGE MCP request failed (HTTP ${response.status})` } })}\n`
      );
      return;
    }
    process.stdout.write(`${text.replace(/\r?\n/g, ' ')}\n`);
  } catch (err) {
    process.stderr.write(`[apex-mcp] ${url}: ${err.message}\n`);
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `Cannot reach APEX PACKAGE at ${url}: ${err.message}` } })}\n`
    );
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  // Serialise requests so replies stay in order.
  chain = chain.then(() => forward(trimmed));
});
rl.on('close', () => {
  chain.then(() => process.exit(0));
});
