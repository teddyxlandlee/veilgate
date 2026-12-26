/**
 * The single Veilgate request lifecycle: transport policy, origin role, path
 * classification, auth/bridge dispatch, then the authenticated gate.
 *
 * The order is a security property. No resource module or resource storage is
 * touched until a valid session has been verified. Every failure on a protected
 * path goes through the same `unifiedNotFound()` call.
 */

import {
  authOrigin,
  mainOrigin,
  type DeploymentConfig
} from './config.js';
import {
  ifNoneMatchMatches,
  cacheControlForPolicy,
  etagModeForResolution,
  normalizeStoredEtag,
  type CacheLike,
  type ResourceCachePolicy
} from './cache.js';
import { classifyPath } from './classify.js';
import { unifiedNotFound } from './notfound.js';
import {
  buildContentDisposition,
  resourceContentSecurityPolicy,
  validateContentType,
  validateRedirectLocation,
  validateResourceKeyForGate,
  type Resolution,
  type ResourceRouter
} from './resource.js';
import {
  verifySession,
  type SessionClaims,
  type SessionVerifyKeyInput
} from './session.js';
import {
  assertResourceKey,
  makeResourceReader,
  sha256Hex,
  type ObjectHead,
  type ObjectReader
} from './storage.js';
import { checkTransport, roleOfHost } from './topology.js';
import { utf8Encode } from './bytes.js';

export interface AuthRouteHandler {
  handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response>;
}

export interface AuthBridgeHandler {
  handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response>;
}

export interface RuntimeContext {
  config: DeploymentConfig;
  env: Readonly<Record<string, string | undefined>>;
  secret(name: string): string | undefined;
  fetch: typeof fetch;
  /** Current time in integer seconds. */
  now: () => number;
  cache: CacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  log(
    event: string,
    fields?: Record<string, string | number | boolean | undefined>
  ): void;
  /** Verification public keys only; the gate never holds a signing key. */
  sessionVerifyKeys: readonly SessionVerifyKeyInput[];
  /** Resource-scoped reader (`makeResourceReader`). The gate re-checks keys. */
  resourceReader: ObjectReader;
  resourceRouter: ResourceRouter;
  /** Present on the auth origin (and on the same-origin main origin). */
  auth?: AuthRouteHandler;
  /** Present for `auth-origin` mode; only performs session handoff. */
  authBridge?: AuthBridgeHandler;
}

function safeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9-]{1,64}$/i.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(name)) return name;
  }
  return 'error';
}

function logSafely(ctx: RuntimeContext, event: string, fields?: Record<string, string | number | boolean | undefined>): void {
  try {
    ctx.log(event, fields);
  } catch {
    // Logging must never change a security decision.
  }
}

function baseHeaders(config: DeploymentConfig, contentType: string): Headers {
  return new Headers({
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    'content-security-policy': resourceContentSecurityPolicy(config),
    vary: 'Cookie'
  });
}

async function executeResolution(
  resolution: Resolution,
  request: Request,
  ctx: RuntimeContext,
  reader: ObjectReader
): Promise<Response> {
  if (resolution.kind === 'not-found') {
    logSafely(ctx, 'resource-not-found');
    return unifiedNotFound(ctx.config);
  }

  if (resolution.kind === 'redirect') {
    const location = validateRedirectLocation(resolution.location);
    if (location === null) {
      logSafely(ctx, 'resource-invalid-redirect');
      return unifiedNotFound(ctx.config);
    }
    return new Response(null, {
      status: 302,
      headers: {
        location,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      }
    });
  }

  if (resolution.kind === 'object') {
    let key: string;
    try {
      key = validateResourceKeyForGate(resolution.key);
      // Defense in depth on top of the resource-scoped reader: the module is
      // pluggable, so its claim about the key is never trusted on its own.
      assertResourceKey(key);
    } catch (error) {
      logSafely(ctx, 'resource-key-rejected', { error: safeErrorCode(error) });
      return unifiedNotFound(ctx.config);
    }

    const etagMode = etagModeForResolution(resolution.etag);
    if (etagMode === 'stored') {
      return await storedObjectRepresentation(request, ctx, reader, key, resolution);
    }

    let stored;
    try {
      stored = await reader.get(key);
    } catch (error) {
      logSafely(ctx, 'resource-read-failed', { error: safeErrorCode(error) });
      return unifiedNotFound(ctx.config);
    }

    const bytes = stored.body;
    const contentType = validateContentType(
      resolution.contentType ?? stored.contentType,
      'application/octet-stream'
    );
    return await representationResponse(
      request,
      ctx,
      bytes,
      contentType,
      resolution.cachePolicy,
      resolution.download,
      etagMode
    );
  }

  if (resolution.kind === 'synthetic') {
    let bytes: Uint8Array;
    if (typeof resolution.body === 'string') {
      bytes = utf8Encode(resolution.body);
    } else if (resolution.body instanceof Uint8Array) {
      bytes = resolution.body;
    } else {
      logSafely(ctx, 'resource-invalid-synthetic');
      return unifiedNotFound(ctx.config);
    }
    const contentType = validateContentType(resolution.contentType, 'application/octet-stream');
    const etagMode = etagModeForResolution(resolution.etag);
    return await representationResponse(
      request,
      ctx,
      bytes,
      contentType,
      resolution.cachePolicy,
      undefined,
      etagMode
    );
  }

  logSafely(ctx, 'resource-invalid-resolution');
  return unifiedNotFound(ctx.config);
}

function representationHeaders(
  ctx: RuntimeContext,
  contentType: string,
  cachePolicy: ResourceCachePolicy | undefined,
  etag: string | null,
  download?: string
): Headers {
  const headers = baseHeaders(ctx.config, contentType);
  headers.set('cache-control', cacheControlForPolicy(cachePolicy));
  if (etag !== null) headers.set('etag', etag);
  if (download !== undefined) {
    const disposition = buildContentDisposition(download);
    if (disposition) headers.set('content-disposition', disposition);
  }
  return headers;
}

async function contentEtag(bytes: Uint8Array): Promise<string> {
  const digest = await sha256Hex(bytes);
  return `"vg-${digest.slice(0, 32)}"`;
}

async function representationResponse(
  request: Request,
  ctx: RuntimeContext,
  bytes: Uint8Array,
  contentType: string,
  cachePolicy: ResourceCachePolicy | undefined,
  download: string | undefined,
  etagMode: 'content' | 'stored' | 'none'
): Promise<Response> {
  const etag = etagMode === 'none' ? null : await contentEtag(bytes);
  const headers = representationHeaders(ctx, contentType, cachePolicy, etag, download);

  if (etag !== null && ifNoneMatchMatches(request.headers.get('if-none-match'), etag)) {
    // Reuse the same cache headers (Cache-Control, Vary, ETag, CSP, nosniff).
    return new Response(null, { status: 304, headers });
  }

  headers.set('content-length', String(bytes.byteLength));
  if (request.method.toUpperCase() === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy, { status: 200, headers });
}

/**
 * `etag: 'stored'` is an explicit opt-in for adapters whose ETag is a reliable
 * validator. A conditional GET or a HEAD can then answer without reading the
 * object body. If the adapter does not supply a usable ETag, the gate falls
 * back to hashing the bytes it actually serves, so a missing or malformed
 * upstream ETag can never turn into a false 304.
 */
async function storedObjectRepresentation(
  request: Request,
  ctx: RuntimeContext,
  reader: ObjectReader,
  key: string,
  resolution: Extract<Resolution, { kind: 'object' }>
): Promise<Response> {
  const conditional = request.headers.get('if-none-match');
  const method = request.method.toUpperCase();
  let head: ObjectHead | undefined;

  if (method === 'HEAD' || conditional !== null) {
    head = await reader.head(key);
    const headEtag = normalizeStoredEtag(head.etag);
    const headContentType = validateContentType(
      resolution.contentType ?? head.contentType,
      'application/octet-stream'
    );
    if (
      headEtag !== null &&
      conditional !== null &&
      ifNoneMatchMatches(conditional, headEtag)
    ) {
      const headers = representationHeaders(
        ctx,
        headContentType,
        resolution.cachePolicy,
        headEtag,
        resolution.download
      );
      return new Response(null, { status: 304, headers });
    }
    if (method === 'HEAD' && headEtag !== null) {
      const headers = representationHeaders(
        ctx,
        headContentType,
        resolution.cachePolicy,
        headEtag,
        resolution.download
      );
      headers.set('content-length', String(head.size));
      return new Response(null, { status: 200, headers });
    }
  }

  const stored = await reader.get(key);
  const contentType = validateContentType(
    resolution.contentType ?? stored.contentType,
    'application/octet-stream'
  );
  const etag = normalizeStoredEtag(stored.etag) ?? (await contentEtag(stored.body));
  const headers = representationHeaders(
    ctx,
    contentType,
    resolution.cachePolicy,
    etag,
    resolution.download
  );

  if (ifNoneMatchMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers });
  }

  headers.set('content-length', String(stored.body.byteLength));
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  const copy = new Uint8Array(stored.body.byteLength);
  copy.set(stored.body);
  return new Response(copy, { status: 200, headers });
}

async function runGate(request: Request, url: URL, ctx: RuntimeContext): Promise<Response> {
  const now = Math.floor(ctx.now());
  const expected = {
    iss: authOrigin(ctx.config),
    aud: mainOrigin(ctx.config)
  };
  const session: SessionClaims | null = await verifySession(
    request.headers.get('cookie'),
    ctx.sessionVerifyKeys,
    now,
    expected,
    ctx.config.sessionCookieName
  );
  if (!session) {
    logSafely(ctx, 'session-denied');
    return unifiedNotFound(ctx.config);
  }

  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    logSafely(ctx, 'method-denied', { method });
    return unifiedNotFound(ctx.config);
  }

  let resolution: Resolution;
  // Re-scope the reader here even though the context contract says it is
  // already resource-scoped. A mis-wired deployment or test cannot hand the
  // module (or the gate's own object read) auth-namespace access.
  const reader = makeResourceReader(ctx.resourceReader);
  try {
    resolution = await ctx.resourceRouter.resolve({
      request,
      url,
      session,
      reader,
      now
    });
  } catch (error) {
    logSafely(ctx, 'resolve-failed', { error: safeErrorCode(error) });
    return unifiedNotFound(ctx.config);
  }

  try {
    return await executeResolution(resolution, request, ctx, reader);
  } catch (error) {
    // A malformed module result or an unexpected storage failure is still the
    // same 404. Operators have the typed error in logs.
    logSafely(ctx, 'execute-failed', { error: safeErrorCode(error) });
    return unifiedNotFound(ctx.config);
  }
}

/**
 * Single entry point for both hosts and both auth topologies.
 *
 * The auth route handlers are injected. The core never imports the auth
 * package, a login adapter, a storage provider, or a platform SDK.
 */
export async function handle(request: Request, ctx: RuntimeContext): Promise<Response> {
  try {
    const url = new URL(request.url);

    // 1. Transport policy runs before classification and applies to every path.
    const transport = checkTransport(url, ctx.config);
    if (!transport.ok) {
      logSafely(ctx, 'transport-denied', { reason: transport.reason });
      return unifiedNotFound(ctx.config);
    }

    // 2. The host's role comes exclusively from static config.
    const role = roleOfHost(url.host, ctx.config);
    if (role === null) return unifiedNotFound(ctx.config);

    // 3. Classify before any auth adapter or resource module sees the request.
    const classified = classifyPath(url.pathname);
    if (classified.kind === 'reject') {
      logSafely(ctx, 'path-rejected');
      return unifiedNotFound(ctx.config);
    }

    // 4. Auth origin serves only `/_auth/*`; everything else is a 404.
    if (role === 'auth') {
      if (classified.kind !== 'auth') return unifiedNotFound(ctx.config);
      if (!ctx.auth) {
        logSafely(ctx, 'auth-unconfigured');
        return unifiedNotFound(ctx.config);
      }
      return await ctx.auth.handle(request, url, ctx);
    }

    // 5. Main origin's `_auth/*` is either the full auth module (same-origin)
    // or the session bridge. It can never fall through to resources.
    if (classified.kind === 'auth') {
      if (ctx.config.topology.mode === 'same-origin') {
        if (!ctx.auth) {
          logSafely(ctx, 'auth-unconfigured');
          return unifiedNotFound(ctx.config);
        }
        return await ctx.auth.handle(request, url, ctx);
      }
      if (!ctx.authBridge) {
        logSafely(ctx, 'auth-bridge-unconfigured');
        return unifiedNotFound(ctx.config);
      }
      return await ctx.authBridge.handle(request, url, ctx);
    }

    // 6/7/8. Session check, resource resolution, representation.
    return await runGate(request, url, ctx);
  } catch (error) {
    // No exception is allowed to escape with a different response shape.
    try {
      ctx.log('handle-failed', { error: safeErrorCode(error) });
    } catch {
      // ignore
    }
    return unifiedNotFound(ctx.config);
  }
}
