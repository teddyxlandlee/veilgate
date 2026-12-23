import { describe, expect, it } from 'vitest';
import { createExampleApp } from '../src/app.js';
import { createDemoHttpServer } from '../src/http.js';

const BASE = 'http://127.0.0.1';

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`${BASE}${path}`, init);
}

function sessionCookie(response: Response): string {
  const header = response.headers.get('set-cookie');
  expect(header).toBeTruthy();
  return (header as string).split(';')[0] as string;
}

describe('minimal example', () => {
  it('hides the page, shows the panel, and serves the page after login', async () => {
    const app = await createExampleApp({ password: 'correct horse' });

    const root = await app.handleRequest(request('/'));
    const missing = await app.handleRequest(request('/does-not-exist'));
    expect(root.status).toBe(404);
    expect(missing.status).toBe(404);
    const rootBody = await root.text();
    expect(rootBody).toBe(await missing.text());
    expect(rootBody).not.toContain('这是一个受保护的页面');

    const panel = await app.handleRequest(request('/_auth/'));
    expect(panel.status).toBe(200);
    expect(await panel.text()).toContain('id="login-form"');

    const wrong = await app.handleRequest(
      request('/_auth/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong', next: '/' })
      })
    );
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: 'bad-password' });

    const login = await app.handleRequest(
      request('/_auth/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'correct horse', next: '/' })
      })
    );
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ next: '/', sub: 'demo-user' });
    const cookie = sessionCookie(login);
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect(login.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(login.headers.get('set-cookie')).not.toContain('Domain=');

    const page = await app.handleRequest(
      request('/', { headers: { cookie } })
    );
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBeTruthy();
    expect(await page.text()).toContain('这是一个受保护的页面');

    const style = await app.handleRequest(
      request('/style.css', { headers: { cookie } })
    );
    expect(style.status).toBe(200);
    expect(style.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(await style.text()).toContain('--accent');

    const logout = await app.handleRequest(
      request('/_auth/logout', { method: 'POST', headers: { cookie } })
    );
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('works through the Node HTTP adapter', async () => {
    const app = await createExampleApp({ password: 'http-password' });
    const server = createDemoHttpServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('test server did not expose a TCP address');
    }
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const hidden = await fetch(`${base}/`);
      expect(hidden.status).toBe(404);

      const login = await fetch(`${base}/_auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'http-password', next: '/' })
      });
      expect(login.status).toBe(200);
      const cookie = sessionCookie(login);

      const page = await fetch(`${base}/`, {
        headers: { cookie }
      });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('这是一个受保护的页面');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });
});
