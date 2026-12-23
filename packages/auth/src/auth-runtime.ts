/** The auth subsystem: panel, verify, logout, and server-only exchange. */

import {
  DeploymentConfigError,
  ObjectStoreUnavailableError,
  authOrigin,
  authSubpath,
  buildClearSessionCookie,
  buildSessionCookie,
  defaultNext,
  issueSession,
  mainOrigin,
  makeAuthReader,
  makeAuthWriter,
  sanitizeNextUrl,
  sessionCookieAttributes,
  validateDeploymentConfig,
  type DeploymentConfig,
  type RuntimeContext
} from '@veilgate/core';
import {
  BodyTooLargeError,
  InvalidJsonError,
  authErrorResponse,
  authNotFoundResponse,
  bearerCredential,
  constantTimeStringEqual,
  jsonResponse,
  methodNotAllowed,
  noContent,
  readJsonBody
} from './http.js';
import { PANEL_ASSETS } from './panel-assets.generated.js';
import {
  DEFAULT_LOGIN_CODE_TTL_SECONDS,
  createObjectLoginCodeStore
} from './code-store.js';
import {
  LoginError,
  type AuthRuntime,
  type AuthRuntimeOptions,
  type LoginCodeStore,
  type LoginPrincipal,
  type PanelAssets
} from './types.js';
import { bridgeCredentialFromEnv, signingKeyFromEnv } from './keys.js';

export const PANEL_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const PANEL_ASSET_CACHE = 'public, max-age=300';
const PANEL_HTML_CACHE = 'public, max-age=60';
const MAX_LOGIN_CODE_TTL = 300;

function safeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(name)) return name;
  }
  return 'error';
}

function logSafely(
  log: RuntimeContext['log'],
  event: string,
  fields?: Record<string, string | number | boolean | undefined>
): void {
  try {
    log(event, fields);
  } catch {
    // logging must not alter an auth decision
  }
}

function validPrincipal(value: unknown): value is LoginPrincipal {
  if (typeof value !== 'object' || value === null) return false;
  const principal = value as Partial<LoginPrincipal>;
  return (
    typeof principal.sub === 'string' &&
    principal.sub.length > 0 &&
    principal.sub.length <= 512 &&
    typeof principal.jti === 'string' &&
    principal.jti.length > 0 &&
    principal.jti.length <= 512 &&
    typeof principal.method === 'string' &&
    principal.method.length > 0 &&
    principal.method.length <= 128
  );
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectStoreUnavailable(error: unknown): boolean {
  return (
    error instanceof ObjectStoreUnavailableError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'ObjectStoreUnavailableError')
  );
}

function panelConfigScript(config: DeploymentConfig): string {
  const value = {
    mode: config.topology.mode,
    sessionHandoff:
      config.topology.mode === 'auth-origin' ? config.topology.sessionHandoff : 'same-origin',
    mainHost: config.topology.mainHost,
    authHost: config.topology.authHost,
    mainOrigin: mainOrigin(config),
    authOrigin: authOrigin(config),
    mainRoot: `${mainOrigin(config)}/`,
    sessionCookieName: config.sessionCookieName,
    defaultNext: defaultNext(config)
  };
  return `globalThis.__VEILGATE_CONFIG__ = Object.freeze(${JSON.stringify(value)});\n`;
}

function panelHeaders(contentType: string, cacheControl: string): Headers {
  return new Headers({
    'content-type': contentType,
    'cache-control': cacheControl,
    'content-security-policy': PANEL_CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer'
  });
}

function servePanelAsset(
  asset: string,
  request: Request,
  config: DeploymentConfig,
  assets: PanelAssets
): Response {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');

  let body: string | null = null;
  let contentType = 'text/plain; charset=utf-8';
  let cacheControl = 'no-store';
  if (asset === 'index') {
    body = assets.indexHtml;
    contentType = 'text/html; charset=utf-8';
    cacheControl = PANEL_HTML_CACHE;
  } else if (asset === 'app.js') {
    body = assets.appJs;
    contentType = 'text/javascript; charset=utf-8';
    cacheControl = PANEL_ASSET_CACHE;
  } else if (asset === 'style.css') {
    body = assets.styleCss;
    contentType = 'text/css; charset=utf-8';
    cacheControl = PANEL_ASSET_CACHE;
  } else if (asset === 'config.js') {
    body = panelConfigScript(config);
    contentType = 'text/javascript; charset=utf-8';
    cacheControl = 'no-store';
  } else {
    return authNotFoundResponse();
  }

  const headers = panelHeaders(contentType, cacheControl);
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(body, { status: 200, headers });
}

export function createAuthRuntime(options: AuthRuntimeOptions): AuthRuntime {
  const { config, login } = options;

  // Re-check the topology against the login adapter's custody declaration.
  // Deployment startup uses the same validation, but the auth layer must not
  // trust a caller to have run it.
  validateDeploymentConfig(config, { credentialCustody: login.credentialCustody });

  const isMainCallback =
    config.topology.mode === 'auth-origin' &&
    config.topology.sessionHandoff === 'main-callback';
  if (isMainCallback && !options.bridgeCredential) {
    throw new DeploymentConfigError(
      'main-callback handoff requires AUTH_BRIDGE_CREDENTIAL for server-to-server exchange'
    );
  }

  const ttl = options.loginCodeTtlSeconds ?? DEFAULT_LOGIN_CODE_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_LOGIN_CODE_TTL) {
    throw new DeploymentConfigError(
      `loginCodeTtlSeconds must be a positive integer no greater than ${MAX_LOGIN_CODE_TTL}`
    );
  }

  // Both wrappers are applied here so even a direct caller cannot hand the
  // auth subsystem a reader that can see resource keys (or vice versa).
  const authReader = makeAuthReader(options.authReader);
  const authWriter = options.authWriter ? makeAuthWriter(options.authWriter) : undefined;
  const codeStore: LoginCodeStore | undefined = isMainCallback
    ? (options.codeStore ??
      (authWriter
        ? createObjectLoginCodeStore({ reader: authReader, writer: authWriter })
        : undefined))
    : undefined;
  if (isMainCallback && !codeStore) {
    throw new DeploymentConfigError(
      'main-callback handoff requires an authWriter or an injected codeStore'
    );
  }
  const assets = options.panelAssets ?? PANEL_ASSETS;

  async function handleVerify(request: Request, ctx: RuntimeContext): Promise<Response> {
    if (request.method.toUpperCase() === 'OPTIONS') {
      return noContent({ allow: 'POST' });
    }
    if (request.method.toUpperCase() !== 'POST') return methodNotAllowed('POST');

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      if (error instanceof BodyTooLargeError || error instanceof InvalidJsonError) {
        logSafely(ctx.log, 'verify-bad-request', {
          reason: error instanceof BodyTooLargeError ? 'body-too-large' : 'invalid-json'
        });
        return authErrorResponse(400, 'bad-request', '请求体必须是大小受限的合法 JSON 对象');
      }
      return authErrorResponse(400, 'bad-request', '请求体无法读取');
    }
    if (!jsonObject(body)) {
      return authErrorResponse(400, 'bad-request', '请求体必须是 JSON 对象');
    }

    const next = sanitizeNextUrl(body.next, config);
    const now = Math.floor(ctx.now());

    let principal: LoginPrincipal;
    try {
      principal = await login.verifyLogin(
        { body, request },
        {
          now,
          audience: config.topology.authHost,
          reader: authReader,
          log: (event, fields) => logSafely(ctx.log, event, fields)
        }
      );
    } catch (error) {
      if (error instanceof LoginError) {
        const status =
          Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
            ? error.status
            : 401;
        const code = /^[a-z0-9-]{1,64}$/i.test(error.code) ? error.code : 'login-failed';
        logSafely(ctx.log, 'verify-rejected', { reason: code, status });
        return authErrorResponse(status, code, error.message, { next });
      }
      if (isObjectStoreUnavailable(error)) {
        logSafely(ctx.log, 'verify-store-unavailable', { reason: safeErrorCode(error) });
        return authErrorResponse(
          503,
          'auth-state-unavailable',
          '暂时无法读取认证状态，请稍后重试',
          { next }
        );
      }
      logSafely(ctx.log, 'verify-exception', { reason: safeErrorCode(error) });
      return authErrorResponse(500, 'auth-error', '认证服务内部错误', { next });
    }
    if (!validPrincipal(principal)) {
      logSafely(ctx.log, 'verify-invalid-principal');
      return authErrorResponse(500, 'auth-error', '认证服务返回了无效的主体', { next });
    }

    if (isMainCallback) {
      if (!codeStore) {
        logSafely(ctx.log, 'handoff-unconfigured');
        return authErrorResponse(503, 'handoff-unavailable', '会话交接未配置', { next });
      }
      let issued;
      try {
        issued = await codeStore.issue({
          sub: principal.sub,
          jti: principal.jti,
          method: principal.method,
          iss: authOrigin(config),
          aud: mainOrigin(config),
          iat: now,
          exp: now + ttl,
          next
        });
      } catch (error) {
        logSafely(ctx.log, 'handoff-code-store-failed', { reason: safeErrorCode(error) });
        return authErrorResponse(503, 'handoff-unavailable', '暂时无法创建一次性登录码', { next });
      }
      logSafely(ctx.log, 'verify-ok', { method: principal.method, handoff: 'main-callback' });
      return jsonResponse({
        next,
        loginCode: issued.code,
        sub: principal.sub,
        jti: principal.jti
      });
    }

    let token: string;
    try {
      token = await issueSession(options.signingKey, {
        sub: principal.sub,
        jti: principal.jti,
        now,
        maxAgeSeconds: config.sessionMaxAgeSeconds,
        iss: authOrigin(config),
        aud: mainOrigin(config),
        ...(options.signingKid !== undefined ? { kid: options.signingKid } : {})
      });
    } catch (error) {
      logSafely(ctx.log, 'verify-issue-failed', { reason: safeErrorCode(error) });
      return authErrorResponse(503, 'session-unavailable', '暂时无法签发会话', { next });
    }

    let setCookie: string;
    try {
      setCookie = buildSessionCookie(token, sessionCookieAttributes(config));
    } catch (error) {
      logSafely(ctx.log, 'verify-cookie-failed', { reason: safeErrorCode(error) });
      return authErrorResponse(503, 'session-unavailable', '暂时无法签发会话', { next });
    }
    logSafely(ctx.log, 'verify-ok', { method: principal.method, handoff: 'direct' });
    return jsonResponse(
      {
        next,
        sub: principal.sub,
        jti: principal.jti,
        exp: now + config.sessionMaxAgeSeconds
      },
      200,
      { 'set-cookie': setCookie }
    );
  }

  function handleLogout(request: Request, ctx: RuntimeContext): Response {
    if (request.method.toUpperCase() !== 'POST') return methodNotAllowed('POST');
    if (isMainCallback) {
      // The main session is a host-only cookie on the main origin; the auth
      // origin cannot clear it. Point the user at the main-origin bridge.
      return jsonResponse({
        ok: true,
        logout: { method: 'POST', url: `${mainOrigin(config)}/_auth/logout` },
        next: `${mainOrigin(config)}/`
      });
    }
    let cookie: string;
    try {
      cookie = buildClearSessionCookie(sessionCookieAttributes(config));
    } catch (error) {
      logSafely(ctx.log, 'logout-cookie-failed', { reason: safeErrorCode(error) });
      return authErrorResponse(500, 'auth-error', '无法清除会话');
    }
    return noContent({ 'set-cookie': cookie });
  }

  async function handleExchange(request: Request, ctx: RuntimeContext): Promise<Response> {
    if (!isMainCallback) return authNotFoundResponse();
    if (request.method.toUpperCase() !== 'POST') return methodNotAllowed('POST');

    const credential = bearerCredential(request);
    if (
      !credential ||
      !options.bridgeCredential ||
      !constantTimeStringEqual(credential, options.bridgeCredential)
    ) {
      logSafely(ctx.log, 'exchange-unauthorized');
      return authErrorResponse(401, 'bridge-unauthorized', '服务器端交接凭证无效');
    }

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      if (error instanceof BodyTooLargeError || error instanceof InvalidJsonError) {
        return authErrorResponse(400, 'bad-request', '请求体必须是大小受限的合法 JSON 对象');
      }
      return authErrorResponse(400, 'bad-request', '请求体无法读取');
    }
    if (!jsonObject(body) || typeof body.code !== 'string' || body.code.length === 0 || body.code.length > 4096) {
      return authErrorResponse(401, 'invalid-login-code', '登录码无效或已过期');
    }
    if (!codeStore) return authErrorResponse(503, 'handoff-unavailable', '会话交接未配置');

    const now = Math.floor(ctx.now());
    let record;
    try {
      record = await codeStore.consume(body.code, now);
    } catch (error) {
      if (isObjectStoreUnavailable(error)) {
        logSafely(ctx.log, 'exchange-store-unavailable', { reason: safeErrorCode(error) });
        return authErrorResponse(503, 'auth-state-unavailable', '暂时无法读取认证状态，请稍后重试');
      }
      logSafely(ctx.log, 'exchange-store-failed', { reason: safeErrorCode(error) });
      return authErrorResponse(503, 'auth-state-unavailable', '暂时无法完成会话交接');
    }
    if (!record) return authErrorResponse(401, 'invalid-login-code', '登录码无效或已过期');
    if (
      record.iss !== authOrigin(config) ||
      record.aud !== mainOrigin(config) ||
      record.exp < now
    ) {
      logSafely(ctx.log, 'exchange-code-scope-rejected');
      return authErrorResponse(401, 'invalid-login-code', '登录码无效或已过期');
    }

    const next = sanitizeNextUrl(record.next, config);
    let token: string;
    try {
      token = await issueSession(options.signingKey, {
        sub: record.sub,
        jti: record.jti,
        now,
        maxAgeSeconds: config.sessionMaxAgeSeconds,
        iss: authOrigin(config),
        aud: mainOrigin(config),
        ...(options.signingKid !== undefined ? { kid: options.signingKid } : {})
      });
    } catch (error) {
      logSafely(ctx.log, 'exchange-issue-failed', { reason: safeErrorCode(error) });
      return authErrorResponse(503, 'session-unavailable', '暂时无法签发会话');
    }

    logSafely(ctx.log, 'exchange-ok', { method: record.method });
    return jsonResponse({
      session: token,
      token,
      next,
      sub: record.sub,
      jti: record.jti,
      exp: now + config.sessionMaxAgeSeconds
    });
  }

  return {
    config,
    async handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response> {
      const route = authSubpath(url.pathname);
      if (!route.ok) return authNotFoundResponse();
      const segments = route.segments;

      if (segments.length === 0) {
        return servePanelAsset('index', request, config, assets);
      }
      if (segments[0] === 'assets' && segments.length === 2) {
        return servePanelAsset(segments[1] as string, request, config, assets);
      }
      if (segments.length > 1) return authNotFoundResponse();
      const routeName = segments[0] as string;

      switch (routeName) {
        case 'verify':
          return await handleVerify(request, ctx);
        case 'logout':
          return handleLogout(request, ctx);
        case 'exchange':
          return await handleExchange(request, ctx);
        case 'index.html':
          return servePanelAsset('index', request, config, assets);
        case 'app.js':
          return servePanelAsset('app.js', request, config, assets);
        case 'style.css':
          return servePanelAsset('style.css', request, config, assets);
        case 'config.js':
          return servePanelAsset('config.js', request, config, assets);
        default:
          return authNotFoundResponse();
      }
    }
  };
}

export interface AuthRuntimeFromEnvOptions
  extends Omit<AuthRuntimeOptions, 'signingKey' | 'signingKid' | 'bridgeCredential'> {
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Assemble the auth runtime while reading `SESSION_SIGNING_KEY` and
 * `AUTH_BRIDGE_CREDENTIAL` from the deployment env. This is the only env-facing
 * reader for those secrets; platform adapters do not interpret them.
 */
export function createAuthRuntimeFromEnv(
  options: AuthRuntimeFromEnvOptions
): AuthRuntime {
  const { env, ...rest } = options;
  const signing = signingKeyFromEnv(env);
  if (!signing) {
    throw new DeploymentConfigError('SESSION_SIGNING_KEY is required');
  }
  const credential = bridgeCredentialFromEnv(env);
  return createAuthRuntime({
    ...rest,
    signingKey: signing.key,
    ...(signing.kid !== undefined ? { signingKid: signing.kid } : {}),
    ...(credential !== undefined ? { bridgeCredential: credential } : {})
  });
}
