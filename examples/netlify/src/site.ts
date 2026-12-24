/**
 * The protected page bundled into the Edge Function.
 *
 * This keeps the example runnable without an external object store. Replace
 * these entries (or `MemoryObjectStore` in `runtime.ts`) with a real
 * ObjectStore when you have real resources to publish.
 */

export const PROTECTED_SITE: Readonly<
  Record<string, { body: string; contentType: string }>
> = Object.freeze({
  'site/index.html': {
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Veilgate 受保护页面</title>
    <link rel="stylesheet" href="/style.css">
  </head>
  <body>
    <main>
      <h1>受保护内容</h1>
      <p>这个页面只有在持有有效 Veilgate 会话时才能看到；未登录的所有请求都是固定的 404。</p>
      <p>会话由独立的 auth origin 签发；资源路由只使用公钥验证会话，不读取用户证书。</p>
      <p>登录入口位于 auth origin 的 <code>/_auth/</code>，不在主站。</p>
    </main>
  </body>
</html>
`
  },
  'site/style.css': {
    contentType: 'text/css; charset=utf-8',
    body: `:root {
  color-scheme: light dark;
  --accent: #0b62d0;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font: 16px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC", sans-serif;
  padding: 12vh 1.5rem;
}
main { max-width: 40rem; margin: 0 auto; }
h1 { color: var(--accent); }
@media (prefers-color-scheme: dark) { :root { --accent: #4da3ff; } }
`
  }
});
