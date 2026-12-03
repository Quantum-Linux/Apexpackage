/**
 * tests/accounts.test.js — APEX Accounts client (login/register/introspection),
 * JWKS JWT verification and the AuthService integration.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { ApexAccounts, AccountsError, createApexAccounts, decodeJwt } from '../accounts/APEX-ACCOUNTS.js';
import { AuthService } from '../api/auth.js';
import { FileStore } from '../storage/file-store.js';
import { makeTestEnv } from './helpers.js';

/**
 * Minimal APEX Accounts stand-in: the surface that is actually deployed.
 * @param {{ opaqueToken?: string, profile?: Record<string, any>, loginStatus?: number, jwks?: any[]|null }} [opts]
 */
async function startMockAccounts(opts = {}) {
  const opaqueToken = opts.opaqueToken ?? 'opaque-token-abc';
  const profile = opts.profile ?? { id: 'apex_user_1', email: 'dev@example.com', name: 'Dev User' };
  const state = { meCalls: 0, loginCalls: 0, lastLoginBody: /** @type {any} */ (null), jwksCalls: 0 };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    /** @type {any} */
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      body = null;
    }
    const send = (/** @type {number} */ status, /** @type {any} */ payload) => {
      const data = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length });
      res.end(data);
    };
    const url = req.url ?? '/';

    if (req.method === 'POST' && url === '/api/v1/auth/login') {
      state.loginCalls++;
      state.lastLoginBody = body;
      if (opts.loginStatus && opts.loginStatus !== 200) return send(opts.loginStatus, { error: 'Invalid credentials' });
      if (!body?.email || !body?.password) return send(400, { error: 'Email and password are required' });
      return send(200, { token: opaqueToken, user: profile, expiresIn: 3600 });
    }
    if (req.method === 'POST' && url === '/api/v1/auth/register') {
      if (!body?.email || !body?.password) return send(400, { error: 'Email and password are required' });
      return send(201, { access_token: opaqueToken, user: profile });
    }
    if (req.method === 'GET' && url === '/api/v1/auth/me') {
      state.meCalls++;
      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${opaqueToken}`) return send(401, { error: 'Not authenticated' });
      return send(200, { user: profile });
    }
    if (req.method === 'GET' && url === '/api/v1/auth/jwks') {
      state.jwksCalls++;
      if (!opts.jwks) return send(404, { error: 'Not found' });
      return send(200, { keys: opts.jwks });
    }
    if (req.method === 'GET' && url === '/api/v1/auth/refresh') return send(404, { error: 'Not found' });
    return send(404, { error: 'Not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    async close() {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

/** @param {string} input */
function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

/** @param {Record<string, any>} header @param {Record<string, any>} payload @param {crypto.KeyObject} privateKey */
function signJwt(header, payload, privateKey) {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return { token: `${signingInput}.${signature.toString('base64url')}`, signingInput };
}

test('APEX Accounts: login and register normalise the session envelope', async () => {
  const mock = await startMockAccounts();
  try {
    const accounts = new ApexAccounts({ baseUrl: mock.url });
    const session = await accounts.login('dev@example.com', 'correct horse battery staple');
    assert.equal(session.token, 'opaque-token-abc');
    assert.equal(session.user.id, 'apex_user_1');
    assert.equal(session.user.email, 'dev@example.com');
    assert.equal(session.user.provider, 'apex-accounts');
    assert.equal(session.expiresIn, 3600);
    assert.deepEqual(mock.state.lastLoginBody, { email: 'dev@example.com', password: 'correct horse battery staple' });

    const registered = await accounts.register({ email: 'new@example.com', password: 'another password', name: 'New' });
    assert.equal(registered.token, 'opaque-token-abc');
  } finally {
    await mock.close();
  }
});

test('APEX Accounts: rejected credentials surface as a structured error', async () => {
  const mock = await startMockAccounts({ loginStatus: 401 });
  try {
    const accounts = new ApexAccounts({ baseUrl: mock.url });
    await assert.rejects(
      () => accounts.login('dev@example.com', 'wrong'),
      (err) => err instanceof AccountsError && err.code === 'ACCOUNTS_REJECTED' && err.details.status === 401
    );
    await assert.rejects(
      () => accounts.me('some-other-token'),
      (err) => err instanceof AccountsError && err.code === 'ACCOUNTS_REJECTED'
    );
  } finally {
    await mock.close();
  }
});

test('APEX Accounts: opaque token verification is cached and expires', async () => {
  const mock = await startMockAccounts();
  let now = 1_700_000_000_000;
  try {
    const accounts = new ApexAccounts({ baseUrl: mock.url, cacheTtlMs: 15000, clock: () => now });

    const first = await accounts.verify('opaque-token-abc');
    assert.equal(first.valid, true);
    assert.equal(first.method, 'introspection');
    assert.equal(first.user.id, 'apex_user_1');
    assert.equal(mock.state.meCalls, 1);

    const second = await accounts.verify('opaque-token-abc');
    assert.equal(second.valid, true);
    assert.equal(mock.state.meCalls, 1, 'cached within the TTL');

    now += 20000;
    const third = await accounts.verify('opaque-token-abc');
    assert.equal(third.valid, true);
    assert.equal(mock.state.meCalls, 2, 're-introspected after the TTL');

    const bad = await accounts.verify('not-a-real-token');
    assert.equal(bad.valid, false);
    assert.equal(bad.reason, 'accounts_rejected');

    const empty = await accounts.verify('');
    assert.equal(empty.valid, false);
    assert.equal(empty.reason, 'no_token');
  } finally {
    await mock.close();
  }
});

test('APEX Accounts: JWTs are verified locally against the published JWKS', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'acct-1', alg: 'RS256', use: 'sig' };
  const mock = await startMockAccounts({ jwks: [jwk] });
  const now = 1_700_000_000_000;
  try {
    const accounts = new ApexAccounts({
      baseUrl: mock.url,
      jwksUrl: `${mock.url}/api/v1/auth/jwks`,
      audience: 'apex-package',
      issuer: 'https://accounts.test',
      clock: () => now,
    });

    const claims = { sub: 'apex_user_9', email: 'jwt@example.com', name: 'JWT User', aud: 'apex-package', iss: 'https://accounts.test', exp: Math.floor(now / 1000) + 600 };
    const valid = signJwt({ alg: 'RS256', typ: 'JWT', kid: 'acct-1' }, claims, privateKey);
    const verdict = await accounts.verify(valid.token);
    assert.equal(verdict.valid, true);
    assert.equal(verdict.method, 'jwks');
    assert.equal(verdict.user.id, 'apex_user_9');
    assert.equal(mock.state.meCalls, 0, 'no introspection call for a verified JWT');
    assert.equal(decodeJwt(valid.token)?.header.kid, 'acct-1');

    // Tampered payload: signature no longer matches.
    const [h, , s] = valid.token.split('.');
    const tamperedPayload = b64url(JSON.stringify({ ...claims, sub: 'apex_user_evil' }));
    const tampered = await accounts.verify(`${h}.${tamperedPayload}.${s}`, { force: true });
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reason, 'invalid_signature');

    // Expired and wrong-audience tokens are refused.
    const expired = signJwt({ alg: 'RS256', kid: 'acct-1' }, { ...claims, exp: Math.floor(now / 1000) - 1 }, privateKey);
    assert.equal((await accounts.verify(expired.token, { force: true })).reason, 'expired');

    const wrongAud = signJwt({ alg: 'RS256', kid: 'acct-1' }, { ...claims, aud: 'someone-else' }, privateKey);
    assert.equal((await accounts.verify(wrongAud.token, { force: true })).reason, 'wrong_audience');

    // Unsigned ("alg":"none") tokens are never accepted.
    const noneToken = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(claims))}.`;
    assert.equal((await accounts.verify(noneToken, { force: true })).valid, false);
  } finally {
    await mock.close();
  }
});

test('APEX Accounts: client is only created when configured, and reports missing endpoints', async () => {
  assert.equal(createApexAccounts({}), null);
  const mock = await startMockAccounts();
  try {
    const accounts = createApexAccounts({ accountsUrl: mock.url, accountsTimeoutMs: 2000 });
    assert.ok(accounts instanceof ApexAccounts);
    assert.equal(accounts.endpoints.login, `${mock.url}/api/v1/auth/login`);

    const capabilities = await accounts.capabilities();
    assert.equal(capabilities.verification, 'introspection');
    assert.equal(capabilities.endpoints.login.deployed, true);
    assert.equal(capabilities.endpoints.me.deployed, true);
    assert.equal(capabilities.endpoints.jwks.deployed, false);

    await assert.rejects(() => accounts.jwks(), (err) => err instanceof AccountsError && err.code === 'ACCOUNTS_JWKS_UNAVAILABLE');
  } finally {
    await mock.close();
  }
});

test('APEX Accounts: AuthService accepts external tokens and mirrors the identity', async () => {
  const mock = await startMockAccounts();
  const env = makeTestEnv();
  try {
    const config = { ...env.config, auth: { ...env.config.auth, accountsUrl: mock.url, accountsCacheTtlMs: 0 } };
    const store = new FileStore({ dir: config.server.dataDir });
    const auth = new AuthService({ store, config });
    assert.ok(auth.accounts, 'accounts client is wired when configured');

    const req = { headers: { authorization: 'Bearer opaque-token-abc' } };
    const resolved = await auth.resolveRequest(/** @type {any} */ (req));
    assert.equal(resolved.user.id, 'apex_user_1');
    assert.equal(resolved.user.email, 'dev@example.com');
    assert.equal(resolved.method, 'apex-accounts:introspection');

    const stored = store.get('users', 'apex_user_1');
    assert.ok(stored, 'external identity is mirrored into the local user table');
    assert.equal(stored.provider, 'apex-accounts');

    // Second call reuses the same local identity (ownership stays stable).
    const again = await auth.requireUser(/** @type {any} */ (req));
    assert.equal(again.id, 'apex_user_1');
    assert.equal(mock.state.loginCalls, 0);

    // A rejected token is a 401, not a silent anonymous request.
    await assert.rejects(
      () => auth.resolveRequest(/** @type {any} */ ({ headers: { authorization: 'Bearer not-a-real-token' } })),
      (err) => err.status === 401 && err.code === 'INVALID_TOKEN'
    );

    // Local accounts keep working in the same deployment.
    const local = await auth.register('local@example.com', 'local-password-1');
    assert.equal(local.user.provider, 'local');
  } finally {
    env.cleanup();
    await mock.close();
  }
});

test('APEX Accounts: an unreachable identity service is a 502, not a rejection', async () => {
  const env = makeTestEnv();
  try {
    const config = { ...env.config, auth: { ...env.config.auth, accountsUrl: 'http://127.0.0.1:9', accountsTimeoutMs: 1000, accountsCacheTtlMs: 0 } };
    const store = new FileStore({ dir: config.server.dataDir });
    const auth = new AuthService({ store, config });
    await assert.rejects(
      () => auth.resolveRequest(/** @type {any} */ ({ headers: { authorization: 'Bearer some-token' } })),
      (err) => err.status === 502 && err.code === 'ACCOUNTS_UNAVAILABLE'
    );
  } finally {
    env.cleanup();
  }
});
