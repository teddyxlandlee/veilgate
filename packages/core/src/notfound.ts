/**
 * The unified 404.
 *
 * The body and headers are deployment constants derived only from the static
 * topology. Nothing from a rejected exchange may reach them: not the target,
 * host, credential state, cause, or module identity.
 */

import {
  authOrigin,
  mainOrigin,
  type DeploymentConfig
} from './config.js';

export const NOT_FOUND_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
});

export function authLoginHref(config: DeploymentConfig): string {
  if (config.topology.mode === 'same-origin') {
    return '/_auth/?next=%2F';
  }
  const target = `${mainOrigin(config)}/`;
  return `${authOrigin(config)}/_auth/?next=${encodeURIComponent(target)}`;
}

const bodyCache = new Map<string, string>();

export function notFoundBody(config: DeploymentConfig): string {
  const key = `${config.topology.mode}|${config.topology.mainHost}|${config.topology.authHost}`;
  const cached = bodyCache.get(key);
  if (cached !== undefined) return cached;
  const href = authLoginHref(config);
  const body = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>404 Not Found</title>
<style>
:root{color-scheme:light dark}
html,body{margin:0;padding:0;background:#fff;color:#1c1c1e}
body{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:34rem;margin:0 auto;padding:18vh 1.5rem 4rem}
h1{margin:0 0 .5rem;font-size:3rem;line-height:1;letter-spacing:-.02em}
p{margin:0 0 1rem;color:#3a3a3c}
a{color:#0b62d0}
@media (prefers-color-scheme:dark){
html,body{background:#000;color:#f2f2f7}
p{color:#c7c7cc}
a{color:#4da3ff}
}
</style>
</head>
<body>
<main>
<h1>404</h1>
<p>你访问的页面不存在。</p>
<p>如果你认为这是一个错误，可以先<strong>登录 / 刷新登录</strong>后再试。</p>
<p><a href="${href}" rel="noopener noreferrer">登录 / 刷新登录</a></p>
</main>
</body>
</html>
`;
  bodyCache.set(key, body);
  return body;
}

export function unifiedNotFound(config: DeploymentConfig): Response {
  return new Response(notFoundBody(config), {
    status: 404,
    headers: { ...NOT_FOUND_HEADERS }
  });
}

/** Backwards-compatible alias for the unified 404. */
export const notFoundResponse = unifiedNotFound;

export function unifiedNotFoundHasNoScript(body: string): boolean {
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, '');
  return !(
    /<script[\s>]/i.test(withoutComments) ||
    /\son[a-z]+\s*=/i.test(withoutComments) ||
    /javascript:/i.test(withoutComments) ||
    /<iframe[\s>]/i.test(withoutComments) ||
    /<meta[^>]+http-equiv\s*=\s*["']?refresh/i.test(withoutComments)
  );
}
