/**
 * Main-origin session bridge for `auth-origin` mode.
 *
 * It owns no login credential, private key, CA key, or auth store. Its only
 * job is: receive a one-time code, exchange it server-to-server with the auth
 * origin, verify the resulting session public-key ticket, and set a host-only
 * cookie. The skill boundary is the public verification key set from config.
 */

import {
  DeploymentConfigError,
  authOrigin,
  authSubpath,
  buildClearSessionCookie,
  buildSessionCookie,
  mainOrigin,
  parseVerifyKeys,
  sanitizeNextUrl,
  sessionCookieAttributes,
  verifySessionToken,
  type DeploymentConfig,
  type RuntimeContext
} from '@veilgate/core';
import {
  authNotFoundResponse,
  jsonResponse,
  methodNotAllowed,
  noContent
} from './http.js';
import type {
  AuthBridgeOptions,
  AuthBridgeRuntime
} from './types.js';
import { bridgeCredentialFromEnv } from './keys.js';

const MAX_CODE_LENGTH = 4096;
const MAX_EXCHANGE_RESPONSE = 64 * 1024;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function bridgeHeaders(): Headers {
  return new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  });
}

function bridgePage(
  status: number,
  title: string,
  message: string,
  link?: string,
  extraHeaders: Record<string, string> = {}
): Response {
  const headers = bridgeHeaders();
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  const linkHtml = link
    ? `<p><a href="${escapeHtml(link)}" rel="noopener noreferrer">返回主站</a></p>`
    : '';
  const body = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
html,body{margin:0;padding:0;background:#fff;color:#1c1c1e}
body{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:34rem;margin:0 auto;padding:18vh 1.5rem 4rem}
a{color:#0b62d0}
@media (prefers-color-scheme:dark){html,body{background:#000;color:#f2f2f7}a{color:#4da3ff}}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${linkHtml}
</main>
</body>
</html>
`;
  return new Response(body, { status, headers });
}

function defaultExchangeUrl(config: DeploymentConfig): string {
  return `${authOrigin(config)}/_auth/exchange`;
}

function validateExchangeUrl(value: string, config: DeploymentConfig): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DeploymentConfigError('exchangeUrl must be an absolute URL');
  }
  const allowedProtocols = config.requireHttps ? ['https:'] : ['https:', 'http:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new DeploymentConfigError('exchangeUrl must use https');
  }
  if (parsed.hostname !== config.topology.authHost) {
    throw new DeploymentConfigError('exchangeUrl must point at the configured auth host');
  }
  if (parsed.port !== '') {
    throw new DeploymentConfigError('exchangeUrl must not specify a port');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new DeploymentConfigError('exchangeUrl must not contain userinfo or a fragment');
  }
  if (parsed.pathname !== '/_auth/exchange') {
    throw new DeploymentConfigError('exchangeUrl path must be /_auth/exchange');
  }
  return parsed.toString();
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createAuthBridge(options: AuthBridgeOptions): AuthBridgeRuntime {
  const { config } = options;
  const isMainCallback =
    config.topology.mode === 'auth-origin' &&
    config.topology.sessionHandoff === 'main-callback';

  if (isMainCallback && !options.bridgeCredential) {
    throw new DeploymentConfigError(
      'main-callback bridge requires AUTH_BRIDGE_CREDENTIAL for server-to-server exchange'
    );
  }
  if (isMainCallback && (options.sessionVerifyKeys?.length ?? 0) === 0) {
    throw new DeploymentConfigError(
      'main-callback bridge requires SESSION_VERIFY_KEYS to verify the exchanged session'
    );
  }

  const exchangeUrl = validateExchangeUrl(
    options.exchangeUrl ?? defaultExchangeUrl(config),
    config
  );
  const timeoutMs = options.fetchTimeoutMs ?? 10_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new DeploymentConfigError('fetchTimeoutMs must be a positive number');
  }

  async function complete(request: Request, url: URL, ctx: RuntimeContext): Promise<Response> {
    if (!isMainCallback) return authNotFoundResponse();
    if (request.method.toUpperCase() !== 'GET') return methodNotAllowed('GET');

    const code = url.searchParams.get('code');
    if (!code || code.length > MAX_CODE_LENGTH) {
      return bridgePage(400, '登录链接无效', '缺少或不合法的登录码。请回到认证面板重新登录。', `${mainOrigin(config)}/`);
    }

    let exchangeResponse: Response;
    try {
      exchangeResponse = await fetchWithTimeout(
        ctx.fetch,
        exchangeUrl,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.bridgeCredential}`,
            'content-type': 'application/json',
            accept: 'application/json'
          },
          body: JSON.stringify({ code })
        },
        timeoutMs
      );
    } catch (error) {
      try {
        ctx.log('bridge-exchange-failed', {
          reason: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'network'
        });
      } catch {
        // ignore
      }
      return bridgePage(503, '认证服务暂不可用', '无法连接认证服务，请稍后重试。', `${mainOrigin(config)}/`);
    }

    if (exchangeResponse.status === 401) {
      return bridgePage(401, '登录链接已失效', '登录码无效、已过期或已使用。请回到认证面板重新登录。', `${mainOrigin(config)}/`);
    }
    if (exchangeResponse.status === 503) {
      return bridgePage(503, '认证服务暂不可用', '认证状态暂时不可用，请稍后重试。', `${mainOrigin(config)}/`);
    }
    if (!exchangeResponse.ok) {
      return bridgePage(502, '会话交接失败', '认证服务返回了异常响应，请稍后重试。', `${mainOrigin(config)}/`);
    }

    let text: string;
    try {
      text = await exchangeResponse.text();
    } catch {
      return bridgePage(502, '会话交接失败', '认证服务响应无法读取，请稍后重试。', `${mainOrigin(config)}/`);
    }
    if (text.length > MAX_EXCHANGE_RESPONSE) {
      return bridgePage(502, '会话交接失败', '认证服务响应过大，请稍后重试。', `${mainOrigin(config)}/`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return bridgePage(502, '会话交接失败', '认证服务返回了无法解析的响应，请稍后重试。', `${mainOrigin(config)}/`);
    }
    if (typeof data !== 'object' || data === null) {
      return bridgePage(502, '会话交接失败', '认证服务没有返回会话，请稍后重试。', `${mainOrigin(config)}/`);
    }
    const sessionField = (data as { session?: unknown; token?: unknown }).session;
    const tokenField = (data as { session?: unknown; token?: unknown }).token;
    const sessionToken = typeof sessionField === 'string'
      ? sessionField
      : typeof tokenField === 'string'
        ? tokenField
        : null;
    if (!sessionToken) {
      return bridgePage(502, '会话交接失败', '认证服务没有返回会话，请稍后重试。', `${mainOrigin(config)}/`);
    }
    const claims = await verifySessionToken(
      sessionToken,
      options.sessionVerifyKeys,
      Math.floor(ctx.now()),
      { iss: authOrigin(config), aud: mainOrigin(config) }
    );
    if (!claims) {
      try {
        ctx.log('bridge-session-invalid');
      } catch {
        // ignore
      }
      return bridgePage(502, '会话交接失败', '认证服务返回的会话无法通过验证，请稍后重试。', `${mainOrigin(config)}/`);
    }

    let setCookie: string;
    try {
      setCookie = buildSessionCookie(sessionToken, sessionCookieAttributes(config));
    } catch {
      return bridgePage(503, '会话交接失败', '无法设置主站会话，请稍后重试。', `${mainOrigin(config)}/`);
    }

    const next = sanitizeNextUrl(
      (data as { next?: unknown }).next,
      config,
      `${mainOrigin(config)}/`
    );
    try {
      ctx.log('bridge-complete-ok');
    } catch {
      // ignore
    }
    return bridgePage(
      200,
      '主站会话已建立',
      '登录已完成。本页面不会自动跳转，请点击下方链接返回主站。',
      next,
      { 'set-cookie': setCookie }
    );
  }

  function logout(request: Request, ctx: RuntimeContext): Response {
    if (!isMainCallback) return authNotFoundResponse();
    if (request.method.toUpperCase() !== 'POST') return methodNotAllowed('POST');
    let cookie: string;
    try {
      cookie = buildClearSessionCookie(sessionCookieAttributes(config));
    } catch {
      return jsonResponse({ error: 'bridge-error', message: '无法清除会话' }, 500);
    }
    try {
      ctx.log('bridge-logout');
    } catch {
      // ignore
    }
    return noContent({ 'set-cookie': cookie });
  }

  return {
    config,
    async handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response> {
      const route = authSubpath(url.pathname);
      if (!route.ok) return authNotFoundResponse();
      const segments = route.segments;
      if (segments.length === 1 && segments[0] === 'complete') {
        return await complete(request, url, ctx);
      }
      if (segments.length === 1 && segments[0] === 'logout') {
        return logout(request, ctx);
      }
      return authNotFoundResponse();
    }
  };
}

export interface AuthBridgeFromEnvOptions
  extends Omit<AuthBridgeOptions, 'sessionVerifyKeys' | 'bridgeCredential'> {
  env: Readonly<Record<string, string | undefined>>;
}

/** Assemble the main bridge from `SESSION_VERIFY_KEYS` and `AUTH_BRIDGE_CREDENTIAL`. */
export function createAuthBridgeFromEnv(
  options: AuthBridgeFromEnvOptions
): AuthBridgeRuntime {
  const { env, ...rest } = options;
  const credential = bridgeCredentialFromEnv(env);
  return createAuthBridge({
    ...rest,
    sessionVerifyKeys: parseVerifyKeys(env.SESSION_VERIFY_KEYS),
    ...(credential !== undefined ? { bridgeCredential: credential } : {})
  });
}
