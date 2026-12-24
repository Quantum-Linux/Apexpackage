/**
 * mcp/server.js — Model Context Protocol endpoint (Streamable HTTP, JSON-RPC 2.0).
 *
 * Endpoint: POST /mcp
 * Auth:     Authorization: Bearer <API secret | API key | session token>
 *           or X-API-Key: <API secret | API key>
 *
 * Responses are plain JSON (application/json), which Streamable HTTP allows.
 * Notifications get 202 with no body. GET /mcp answers 405 because this server
 * does not open a standalone SSE stream.
 */
import { readBody, sendJson, clientIp } from '../api/http.js';
import { MCP_TOOLS, callMcpTool } from './tools.js';

const SUPPORTED_PROTOCOLS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL = '2025-03-26';

const INSTRUCTIONS = [
  'APEX PACKAGE builds signed .apx application packages from project ZIP files.',
  'Use apex_build_package with a base64 ZIP to build and sign a package.',
  'Then use apex_download_package and apex_download_source_bundle to fetch the signed .apx and its source bundle.',
  'The .apx file contains endpoint stubs only; the source bundle holds the compiled modules.',
  'Use apex_deploy_package to publish a runtime URL, and apex_runtime_info to inspect it.',
].join(' ');

/** @param {unknown} id @param {unknown} result */
function rpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

/** @param {unknown} id @param {number} code @param {string} message @param {Record<string, unknown>} [data] */
function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

/**
 * Process one JSON-RPC message. Returns null for notifications.
 * @param {any} message
 * @param {any} ctx
 * @param {{ id: string, email: string }} user
 * @param {string} ip
 */
async function processMessage(message, ctx, user, ip) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message?.id ?? null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object');
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  // Notifications (for example notifications/initialized) never get a reply.
  if (isNotification) return null;

  try {
    switch (method) {
      case 'initialize': {
        const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'apex-package', title: 'APEX PACKAGE', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: MCP_TOOLS });
      case 'tools/call': {
        const name = params && typeof params.name === 'string' ? params.name : '';
        const args = params && params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!MCP_TOOLS.some((tool) => tool.name === name)) {
          return rpcError(id, -32602, `Unknown tool: ${name || '<missing>'}`);
        }
        const result = await callMcpTool({ ctx, user, name, args, clientIp: ip });
        return rpcResult(id, result);
      }
      case 'resources/list':
        return rpcResult(id, { resources: [] });
      case 'prompts/list':
        return rpcResult(id, { prompts: [] });
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    const code = /** @type {any} */ (err)?.code ?? 'MCP_TOOL_ERROR';
    const messageText = (err && /** @type {Error} */ (err).message) || String(err);
    if (method === 'tools/call') {
      return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message: messageText } }) }],
        isError: true,
      });
    }
    return rpcError(id, -32000, messageText, { code });
  }
}

/**
 * Handle an HTTP request to /mcp. Always returns true (route handled).
 * @param {{ req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, ctx: any }} input
 */
export async function handleMcpHttp({ req, res, ctx }) {
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'DELETE') {
    res.writeHead(405, {
      allow: 'POST',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST /mcp with JSON-RPC 2.0 for MCP requests' } }));
    return true;
  }
  if (method !== 'POST') {
    res.writeHead(405, { allow: 'POST' });
    res.end();
    return true;
  }

  // Authentication uses the standard API credentials (API secret, API key or session token).
  const user = await ctx.auth.requireUser(req);
  const ip = clientIp(req);

  const maxBytes = Math.ceil(ctx.config.limits.maxUploadBytes * (4 / 3)) + 2 * 1024 * 1024;
  const bodyBuffer = await readBody(req, maxBytes);
  let payload;
  try {
    payload = JSON.parse(bodyBuffer.toString('utf8') || 'null');
  } catch {
    sendJson(res, 400, rpcError(null, -32700, 'Parse error: body is not valid JSON'));
    return true;
  }

  if (payload === null) {
    sendJson(res, 400, rpcError(null, -32600, 'Invalid Request: empty JSON-RPC message'));
    return true;
  }

  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      sendJson(res, 400, rpcError(null, -32600, 'Invalid Request: empty batch'));
      return true;
    }
    const responses = [];
    for (const item of payload) {
      const response = await processMessage(item, ctx, user, ip);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      res.writeHead(202, { 'content-length': '0' });
      res.end();
      return true;
    }
    sendJson(res, 200, responses, { 'mcp-protocol-version': DEFAULT_PROTOCOL });
    return true;
  }

  const response = await processMessage(payload, ctx, user, ip);
  if (!response) {
    res.writeHead(202, { 'content-length': '0' });
    res.end();
    return true;
  }
  sendJson(res, 200, response, { 'mcp-protocol-version': DEFAULT_PROTOCOL });
  return true;
}
