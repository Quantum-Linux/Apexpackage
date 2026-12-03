# APEX Accounts

APEX Accounts is the identity service of the APEXEND ecosystem: it owns
accounts, sessions and profiles, and APEX PACKAGE consumes it instead of
inventing a second identity store.

Implementation: [`accounts/APEX-ACCOUNTS.js`](APEX-ACCOUNTS.js) (client),
wired into [`api/auth.js`](../api/auth.js).

## What is actually deployed

Probed against `https://apex-cloud-0f5f.fly.dev` on 2026-12-01:

| Endpoint | Method | Result | Meaning |
| --- | --- | --- | --- |
| `/api/v1/auth/register` | POST | `400 {"error":"Email and password are required"}` | deployed, JSON in/out |
| `/api/v1/auth/login` | POST | `400 {"error":"Email and password are required"}` | deployed, JSON in/out |
| `/api/v1/auth/me` | GET | `401 {"error":"Not authenticated"}` | deployed, bearer token |
| `/api/v1/auth/jwks` | GET | `404 {"error":"Not found"}` | **not deployed** |
| `/api/v1/auth/refresh` | GET | `404` | not deployed |
| `/api/v1/auth/verify` | GET | `404` | not deployed |

Because there is no JWKS endpoint, **token verification defaults to
introspection**: the bearer token is treated as opaque and validated with
`GET /api/v1/auth/me`. This works regardless of the token's internal format
(opaque, HS256 JWT, or anything else) and needs no shared secret.

If a deployment later publishes keys, set `APEX_ACCOUNTS_JWKS_URL` and APEX
PACKAGE verifies tokens locally instead: signature (`RS256/384/512`,
`ES256/384`, `EdDSA`), `exp`, `nbf`, `iss` and `aud`. The JWKS is cached for
5 minutes and re-fetched on an unknown `kid`; a JWT signed by an unknown key is
rejected, never downgraded to introspection.

## Configuration

```bash
APEX_ACCOUNTS_URL=https://apex-cloud-0f5f.fly.dev   # identity service base
APEX_ACCOUNTS_JWKS_URL=                             # optional, enables local JWT verification
APEX_ACCOUNTS_AUDIENCE=                             # optional, checked against `aud`
APEX_ACCOUNTS_ISSUER=                               # optional, checked against `iss`
APEX_ACCOUNTS_TIMEOUT_MS=10000
APEX_ACCOUNTS_CACHE_TTL_MS=15000                    # introspection result cache
```

`APEX_ACCOUNTS_URL` accepts either the service root or its `/api/v1` suffix.
When it is unset, APEX PACKAGE runs in standalone mode with its own local
accounts and nothing here is used.

## Behaviour when configured

1. Bearer tokens that the local HMAC secret cannot verify are handed to APEX
   Accounts.
2. A verified external identity is mirrored into the local user table
   (`provider: "apex-accounts"`) so ownership, package lists and audit records
   keep working; the external subject id is the user id.
3. Local registration/login endpoints keep working for standalone deployments;
   in a pure APEX Accounts deployment, clients log in against APEX Accounts and
   send the resulting token as `Authorization: Bearer`.
4. Failures are explicit: `401 INVALID_TOKEN` with the reason
   (`accounts_rejected`, `expired`, `wrong_audience`, `invalid_signature`,
   `accounts_unreachable`, …) instead of silently accepting the token.

## Client usage

```js
import { ApexAccounts } from './accounts/index.js';

const accounts = new ApexAccounts({ baseUrl: 'https://apex-cloud-0f5f.fly.dev' });

const session = await accounts.login('dev@example.com', 'correct horse battery staple');
session.token;           // opaque token, used as a bearer token
session.user;            // { id, email, name, provider, picture }

const verdict = await accounts.verify(session.token);
// { valid: true, method: 'introspection', user, claims, reason }
```

From a browser, call your own backend with the token; never ship an APEX
Accounts client secret (there is none — the token is the credential).

## Not implemented on the service (reported, not faked)

- `GET /auth/jwks` — key publication (would enable stateless verification).
- `POST /auth/refresh` — token refresh; sessions are re-established by logging
  in again.
- `POST /auth/verify` — dedicated introspection endpoint; `/auth/me` is used.

Adding those endpoints requires no change here for JWKS (set the URL) and a
small client method for refresh; until then APEX PACKAGE does not pretend they
exist. `GET /api/system/capabilities` reports the live probe result under
`accounts`.
