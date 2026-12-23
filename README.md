# Veilgate

Veilgate is an authenticated gate with a byte-identical 404 veil. Unauthenticated requests to every
non-`_auth` path receive the same fixed response, no matter whether the resource exists, the method is
allowed, the session is expired, or the backend is down. Only a valid session reaches a pluggable
resource module.

This workspace implements the baseline architecture from
`CBL-Explorer/docs/authenticated-gate.md` (design baseline v2), using pnpm.

## Packages

| Package | Responsibility |
|---|---|
| `@veilgate/core` | Topology/config, transport policy, path classifier, session JWTs, unified 404, cache policy, storage ports + key-space guards, memory store, resource router, and the single `handle()`. No provider or platform imports. |
| `@veilgate/auth` | Auth panel (inlined assets), `/_auth/*` router, `LoginMethod` adapter contract, session issuance, one-time opaque login codes, and the main-origin session bridge. |
| `@veilgate/login-cert` | Optional reference login adapter: CBL Ed25519 certificates, timestamped holder proof, typed revocation lookup, and offline certificate issuance helpers. |
| `@veilgate/resources-flat` | Optional baseline resource module mapping a URL mount to a safe key prefix. |
| `@veilgate/platform-netlify` | Thin Netlify Edge Function adapter (`createNetlifyGateway`), env/cache/waitUntil mapping and `netlify-cdn-cache-control`. |
| `@veilgate/platform-cloudflare` | Thin Cloudflare Pages/Worker adapter (`createCloudflarePagesFunction`) and the production R2 `ObjectStore` adapter (`createR2ObjectStore`). |

## Running

```bash
pnpm install
pnpm build       # builds every package; generates the inlined auth panel
pnpm test        # build + vitest (core/auth/login-cert/flat-files/platform contracts/architecture)
```

The core test suite does not depend on `@veilgate/login-cert` or `@veilgate/resources-flat`, and runs
with an in-memory `ObjectStore` under Node's Web Crypto implementation.

## Recommended topology

The default is `auth-origin` + `main-callback`:

```text
main.example             auth.main.example
  /...                   /_auth/            panel + login endpoints
  /_auth/* -> bridge     /_auth/verify      credential verification
     complete            /_auth/exchange    server-to-server code exchange
     logout                     /...       404, never a resource
```

- The auth origin serves the panel, login endpoints, login code exchange, and auth state. It never
  serves protected resources.
- The main origin's `/_auth/*` is only the session bridge. `/_auth/complete` consumes a one-time code
  server-to-server and sets a host-only `__Host-...` cookie.
- The session cookie on the main origin is `Secure; HttpOnly; SameSite=Lax; Path=/` and has no
  `Domain`. The auth origin never sees it.
- The sign-in proof binds `timestamp|authHost`; the session JWT binds `iss=auth origin` and
  `aud=main origin`. Both are checked exactly.
- `domain-cookie` is supported as a compatibility handoff (`Domain=<mainHost>`, `__Secure-...`), only
  when `authHost` is a strict subdomain of `mainHost`.
- `same-origin` is supported, but is refused at startup when the login adapter declares
  `origin-local-reusable-secret` and `resourcesMayExecuteScripts` is true (the default).
- Every path in this matrix receives the unified 404 on transport failure, including `/_auth/*` and
  the auth origin.

## Wiring the runtime

Platform adapters only map the platform and call this context factory:

```ts
import {
  MemoryObjectStore,
  ResourceRouter,
  handle,
  makeResourceReader,
  parseVerifyKeys,
  resolveDeploymentConfig,
  type CacheLike,
  type ObjectStore,
  type RuntimeContext
} from '@veilgate/core';
import {
  createAuthBridgeFromEnv,
  createAuthRuntimeFromEnv
} from '@veilgate/auth';
import { CblCertificateLoginMethod } from '@veilgate/login-cert';
import { FlatFilesModule } from '@veilgate/resources-flat';
import { createNetlifyGateway } from '@veilgate/platform-netlify';

interface Services {
  env: Readonly<Record<string, string | undefined>>;
  readEnv(name: string): string | undefined;
  previewHostSuffixes: readonly string[];
  fetch: typeof fetch;
  now: () => number;
  cache: CacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  log: RuntimeContext['log'];
  bindings: Readonly<Record<string, unknown>>;
}

function createContext(services: Services, store: ObjectStore): RuntimeContext {
  const config = resolveDeploymentConfig(services.env, {
    blockedHostSuffixes: services.previewHostSuffixes,
    credentialCustody: 'origin-local-reusable-secret'
  });

  const login = new CblCertificateLoginMethod({
    caPublicKey: services.readEnv('CA_PUBLIC_KEY') // a public key, not a secret
  });
  const auth = createAuthRuntimeFromEnv({
    env: services.env,
    config,
    login,
    authReader: store,
    authWriter: store
  });
  const authBridge = config.topology.mode === 'auth-origin'
    ? createAuthBridgeFromEnv({ env: services.env, config })
    : undefined;

  return {
    config,
    env: services.env,
    secret: (name) => services.readEnv(name),
    fetch: services.fetch,
    now: services.now,
    cache: services.cache,
    ...(services.waitUntil ? { waitUntil: services.waitUntil } : {}),
    log: services.log,
    sessionVerifyKeys: parseVerifyKeys(services.readEnv('SESSION_VERIFY_KEYS')),
    resourceReader: makeResourceReader(store),
    resourceRouter: new ResourceRouter([
      new FlatFilesModule({ mount: '/files', keyPrefix: 'files/' })
    ]),
    ...(auth ? { auth } : {}),
    ...(authBridge ? { authBridge } : {})
  };
}
```

The browser/session exchange fetch used by the bridge must perform a real HTTPS request to the auth
origin in production. The R2 adapter can be wired with
`createR2ObjectStore((services.bindings as { BUCKET: R2BucketLike }).BUCKET)`; local development and
tests can use `new MemoryObjectStore()`. Any `ObjectStore` implementation works, but the auth store
and resource store should use separate credentials/buckets in high-assurance deployments.

### Netlify

One catch-all Edge Function handles both configured hosts:

```ts
export default createNetlifyGateway({
  createContext: (services) => createContext(services, store)
});
```

Use a single route declaration, with no platform static panel:

```toml
[[edge_functions]]
function = "gateway"
path = "/*"
```

The adapter supplies `netlify-cdn-cache-control: no-store` to any response with a private/no-store
cache policy and forbids `.netlify.app` hosts.

### Cloudflare Pages

```ts
import { createCloudflarePagesFunction } from '@veilgate/platform-cloudflare';

export const onRequest = createCloudflarePagesFunction({
  createContext: (services) => createContext(services, store)
});
```

The adapter supplies `CDN-Cache-Control: no-store` and `Cloudflare-CDN-Cache-Control: no-store`,
forbids `.pages.dev` preview hosts, and exposes R2 bindings through `services.bindings`.

## Configuration (deploy-time env)

| Variable | Notes |
|---|---|
| `PUBLIC_HOST` | Required main origin host. Never derived from `Host`. |
| `AUTH_HOST` | Required for `auth-origin`; optional and must equal `PUBLIC_HOST` for `same-origin`. |
| `AUTH_MODE` | Default `auth-origin`; supports `same-origin`. |
| `SESSION_HANDOFF` | `main-callback` (default) or `domain-cookie`. `domain-cookie` requires `AUTH_HOST` to be a strict subdomain of `PUBLIC_HOST`. |
| `AUTH_BRIDGE_CREDENTIAL` | Secret; required for `main-callback`. Sent as `Authorization: Bearer ...` from the main bridge to `/_auth/exchange`. |
| `SESSION_SIGNING_KEY` | Auth-only secret. PEM, base64(PEM), or JSON `{ "key": "...", "kid": "optional" }`. |
| `SESSION_VERIFY_KEYS` | Public keys for the gate/bridge: JSON array of PEM/base64 strings or `{ "key": "...", "kid": "..." }`. Use `kid` for rotation. |
| `SESSION_COOKIE_NAME` | Defaults to `__Host-veilgate_session` (host-only handoffs) or `__Secure-veilgate_session` (`domain-cookie`). Prefixes are enforced. |
| `SESSION_MAX_AGE` | Seconds, default `86400`. |
| `SESSION_NOW_TOLERANCE` | Non-negative integer, default `30`. |
| `RESOURCES_MAY_EXECUTE_SCRIPTS` | Default `true`. Set false only when the deployment enforces a no-script resource policy. |
| `AUTH_ORIGIN` / `PUBLIC_ORIGIN` | Optional absolute origin checks; must match the configured hosts. |
| `BLOCKED_HOST_SUFFIXES` | Optional comma-separated extra preview suffixes; platforms also inject their own. |
| `CA_PUBLIC_KEY` | Public CA key consumed by `@veilgate/login-cert`. |
| `AUTH_STORE_*` / `RESOURCE_STORE_*` | Storage credentials, managed by the separate `ObjectStore` adapters; core never reads them. |

Key formats are parsed by helpers, not core I/O: `parseVerifyKeys` (core public keys) and
`signingKeyFromEnv` / `createAuthRuntimeFromEnv` (auth-only secret). `SESSION_SIGNING_KEY` is never
used by the gate, the bridge, resource modules, or platform adapters.

## Auth API and cookies

- `POST /_auth/verify` with JSON `{ certificate, timestamp, host, signature, next }` for the CBL
  adapter. Successful `same-origin` / `domain-cookie` responds with `Set-Cookie` and
  `{ next, sub, jti, exp }`. `main-callback` responds with `{ next, loginCode, sub, jti }` and no
  cookie; the code is a random, one-time, auth-state-recorded value (not a JWT and not a session).
- `POST /_auth/exchange` is server-to-server only, requires the bridge credential, consumes the code,
  mints the final session, and returns it to the bridge. A browser with no bridge credential gets
  `401`; it cannot exchange a code.
- `GET /_auth/complete?code=...` exchanges, verifies the returned session public-key ticket, sets the
  host-only cookie, and displays a plain link to the validated `next`. It never auto-redirects.
- `POST /_auth/logout` clears the cookie in same-origin/domain-cookie mode. In `main-callback` mode it
  points to the main bridge, which clears the host-only cookie.
- Panel assets are served by the auth module itself (`/_auth/`, `/_auth/app.js`, `/_auth/style.css`,
  dynamic `/_auth/config.js`). The panel uses a strict CSP, non-extractable IndexedDB keys, no inline
  handlers, no element HTML injection, no dynamic code execution, and no web storage.

Auth-origin failures are explicit (`400/401/405/500/503`). Main-origin non-auth failures are always the
unified 404, including authenticated resource failures.

## Storage and namespace rules

- Resource keys may not begin with the top-level `_auth/` segment (case variants are rejected too).
  Auth keys must begin with exact `_auth/`. Both read and write wrappers enforce this, and the gate
  re-checks the final resource key.
- `ObjectNotFoundError`, `ObjectStoreUnavailableError`, and `ReservedKeyError` are the normalized
  errors; adapters map vendor errors to them.
- `MemoryObjectStore` records every read, which is what the "unauthenticated requests perform zero
  storage reads" tests assert.
- The object-backed login-code store consumes by deleting the hashed code object. Generic object
  stores do not expose conditional writes, so a deployment with concurrent exchangers should inject
  a `LoginCodeStore` backed by an atomic KV/conditional-write primitive. Expiry is 60 seconds by
  default.
- Protected responses are always `private` (or `no-store` for redirects/failures), include
  `Vary: Cookie`, and never carry a `public` cache directive. Panel assets are public. The auth
  bridge and gate are the only places that validate a session; neither sees a signing key.

## Tests

The suites cover path encoding/case boundaries, transport/preview/HTTP denial, uniform 404 bytes and
headers, session algorithm/audience/issuer/expiry/kid rotation, cookie attributes for all handoffs,
main-callback code issuance/one-time consumption/replay/audience/issuer/expiry, browser rejection of
exchange, bridge failure mapping, panel CSP and self-hosting, CBL certificate/login/revocation
fail-closed behavior, resource key-space guards, zero storage reads before authentication, cache
policy/conditional requests, flat-files mapping, R2 pagination/error mapping, Netlify and Cloudflare
adapter contracts, and structural dependency/key/404 boundary checks.

Not yet included in the baseline: a Netlify production object-store adapter (inject any
`ObjectStore`), case/version resource module, authorization ACLs, and a full browser E2E suite.

## Operational notes and residual risk

- **Storage failures look like 404.** The gate intentionally collapses storage/module failures into
  the unified 404. Monitor logs (typed error names only, never cookies/certificates/keys) rather than
  HTTP status for availability alerts.
- **Revocation applies to future logins.** The gate does not read the auth revocation list; a session
  remains valid until its expiry (24 h by default). Keep session lifetimes short for faster
  revocation windows.
- **Auth-origin availability.** Existing sessions continue to validate until expiry, but new logins
  and renewals stop if the auth origin is unavailable. Monitor the auth origin separately.
- **`domain-cookie` trusts every subdomain of the main host.** Prefer `main-callback` unless migrating
  a legacy deployment and the subdomain inventory is trusted. `__Secure-` cannot provide the
  host-only isolation of `__Host-`.
- **One-time code consumption concurrency.** The generic object store implementation checks and
  deletes the hashed code object without a compare-and-swap guarantee. Use an injected
  `LoginCodeStore` with an atomic consume primitive for multi-isolate concurrent exchanges.
- **Login CSRF.** Credential login does not rely on cookies, but an attacker-triggered browser flow
  can still log a victim into the attacker's identity. Add `Origin`/`Sec-Fetch-Site` checks or an
  explicit CSRF policy if that matters for the application.
- **Content isolation.** An independent auth origin protects reusable browser credentials (for
  example CBL private keys), not the resources from scripts running under the authenticated main
  origin. Resource scripts still share the session with other resources on that origin, as expected
  for authentication-only gates. Per-resource authorization requires a new threat model and cache
  key design.
