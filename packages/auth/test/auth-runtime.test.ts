import { describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  handle,
  unifiedNotFound
} from '@veilgate/core';
import {
  createAuthBridgeFromEnv,
  createAuthRuntimeFromEnv,
  createAuthRuntime,
  createAuthBridge,
  PANEL_CSP
} from '@veilgate/auth';
import {
  NOW,
  authRequest,
  fakeLogin,
  mainRequest,
  makeAuthStack,
  makeConfig,
  makeContext,
  makeKeys,
  request
} from './helpers.js';

function cookieFrom(response: Response): string {
  return response.headers.get('set-cookie') ?? '';
}

function cookieValue(cookie: string): string {
  return cookie.split(';')[0]!.split('=').slice(1).join('=');
}

function resourceModule(key = 'files/a') {
  return {
    name: 'test-resource',
    mounts: ['/files'],
    async resolve() {
      return { kind: 'object' as const, key };
    }
  };
}

function resourceStore() {
  return new MemoryObjectStore({
    initial: {
      'files/a': { body: 'protected', contentType: 'text/plain' }
    }
  });
}

describe('auth panel and auth route surface', () => {
  it('serves the panel, assets, and dynamic config itself with strict panel CSP', async () => {
    const config = makeConfig('same-origin');
    const stack = await makeAuthStack({ config });

    const page = await handle(request('/_auth/', { cookie: '' }), stack.ctx);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('content-security-policy')).toBe(PANEL_CSP);
    const html = await page.text();
    expect(html).toContain('/_auth/app.js');
    expect(html).toContain('/_auth/config.js');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toContain('<style');
    expect(html).not.toContain('innerHTML');

    const rootNoSlash = await handle(request('/_auth'), stack.ctx);
    expect(rootNoSlash.status).toBe(200);
    expect(await rootNoSlash.text()).toBe(html);

    const js = await handle(request('/_auth/app.js'), stack.ctx);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    const app = await js.text();
    expect(app).not.toContain('innerHTML');
    expect(app).not.toMatch(/\beval\s*\(/);
    expect(app).not.toContain('localStorage');
    expect(app).not.toContain('sessionStorage');
    expect(app).not.toContain('document.cookie');
    expect(app).toContain("crypto.subtle.importKey('pkcs8'");

    const css = await handle(request('/_auth/style.css'), stack.ctx);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');

    const alias = await handle(request('/_auth/assets/app.js'), stack.ctx);
    expect(alias.status).toBe(200);
    expect(alias.headers.get('content-type')).toContain('javascript');

    const configJs = await handle(request('/_auth/config.js'), stack.ctx);
    expect(configJs.status).toBe(200);
    expect(configJs.headers.get('cache-control')).toBe('no-store');
    const configBody = await configJs.text();
    expect(configBody).toContain('main.example');
    expect(configBody).toContain('https://main.example');
    expect(configBody).not.toContain('bridge-secret');
    expect(configBody).not.toContain('PRIVATE KEY');
    expect(configBody).not.toContain('revoked');

    const head = await handle(request('/_auth/app.js', { method: 'HEAD' }), stack.ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const postPage = await handle(request('/_auth/', { method: 'POST' }), stack.ctx);
    expect(postPage.status).toBe(405);
    expect(postPage.headers.get('allow')).toBe('GET, HEAD');
    const missing = await handle(request('/_auth/nope', { method: 'PUT' }), stack.ctx);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });

  it('uses method semantics for verify, logout, exchange, and panel assets', async () => {
    const stack = await makeAuthStack({ config: makeConfig('same-origin') });
    const getVerify = await handle(request('/_auth/verify'), stack.ctx);
    expect(getVerify.status).toBe(405);
    expect(getVerify.headers.get('allow')).toBe('POST');
    const options = await handle(request('/_auth/verify', { method: 'OPTIONS' }), stack.ctx);
    expect(options.status).toBe(204);
    expect(options.headers.get('allow')).toBe('POST');
    expect(options.headers.get('cache-control')).toBe('no-store');
    const getLogout = await handle(request('/_auth/logout'), stack.ctx);
    expect(getLogout.status).toBe(405);
    const getExchange = await handle(request('/_auth/exchange'), stack.ctx);
    expect(getExchange.status).toBe(404);
  });

  it('routes every auth-path method to auth and never to resources', async () => {
    const stack = await makeAuthStack({ config: makeConfig() });
    for (const method of ['GET', 'POST', 'HEAD', 'OPTIONS', 'DELETE']) {
      const response = await handle(
        authRequest('/_auth/unknown', { method }),
        stack.ctx
      );
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toContain('application/json');
    }
    const authOriginResource = await handle(
      request('/files/a', { host: 'auth.main.example' }),
      stack.ctx
    );
    expect(authOriginResource.status).toBe(404);
    expect(stack.store.readCount).toBe(0);
  });
});

describe('same-origin verification and cookie', () => {
  it('issues a host-only __Host- session cookie accepted by the main gate', async () => {
    const config = makeConfig('same-origin');
    const stack = await makeAuthStack({
      config,
      store: resourceStore(),
      modules: [resourceModule()]
    });
    const verify = await handle(
      request('/_auth/verify', {
        method: 'POST',
        body: { token: 'good', next: '/files/a' }
      }),
      stack.ctx
    );
    expect(verify.status).toBe(200);
    expect(verify.headers.get('cache-control')).toBe('no-store');
    const cookie = cookieFrom(verify);
    expect(cookie).toContain('__Host-veilgate_session=');
    expect(cookie).not.toContain('Domain=');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=86400');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    const payload = await verify.json();
    expect(payload).toMatchObject({
      next: '/files/a',
      sub: 'alice',
      jti: 'jti-good',
      exp: NOW + 86400
    });
    expect(JSON.stringify(payload)).not.toContain('eyJ');

    const resource = await handle(
      request('/files/a', { cookie: `${config.sessionCookieName}=${cookieValue(cookie)}` }),
      stack.ctx
    );
    expect(resource.status).toBe(200);
    expect(await resource.text()).toBe('protected');
  });

  it('returns 400/401/500/503 without setting a cookie', async () => {
    const stack = await makeAuthStack({ config: makeConfig('same-origin') });
    const badJson = await handle(
      request('/_auth/verify', { method: 'POST', body: '{bad' }),
      stack.ctx
    );
    expect(badJson.status).toBe(400);
    const oversized = await handle(
      request('/_auth/verify', {
        method: 'POST',
        body: { token: 'good', padding: 'x'.repeat(70_000) }
      }),
      stack.ctx
    );
    expect(oversized.status).toBe(400);
    expect(cookieFrom(oversized)).toBe('');

    const rejected = await handle(
      request('/_auth/verify', { method: 'POST', body: { token: 'fail' } }),
      stack.ctx
    );
    expect(rejected.status).toBe(401);
    expect(cookieFrom(rejected)).toBe('');
    expect(await rejected.json()).toMatchObject({ error: 'bad-credential' });

    const unavailable = await handle(
      request('/_auth/verify', { method: 'POST', body: { token: 'unavailable' } }),
      stack.ctx
    );
    expect(unavailable.status).toBe(503);
    expect(cookieFrom(unavailable)).toBe('');

    const crash = await handle(
      request('/_auth/verify', { method: 'POST', body: { token: 'crash' } }),
      stack.ctx
    );
    expect(crash.status).toBe(500);
    expect(cookieFrom(crash)).toBe('');
    const crashText = await crash.text();
    expect(crashText).not.toContain('internal detail');
    expect(crashText).not.toContain('secret');
  });

  it('ignores hostile next targets and supports encoded auth path classification', async () => {
    const stack = await makeAuthStack({ config: makeConfig('same-origin') });
    const verify = await handle(
      request('/%5Fauth/verify', {
        method: 'POST',
        body: { token: 'good', next: 'https://evil.example/' }
      }),
      stack.ctx
    );
    expect(verify.status).toBe(200);
    const payload = await verify.json();
    expect(payload.next).toBe('/');
    expect(payload.loginCode).toBeUndefined();
    expect(payload.session).toBeUndefined();
  });

  it('clears a host-only cookie on logout', async () => {
    const stack = await makeAuthStack({ config: makeConfig('same-origin') });
    const logout = await handle(
      request('/_auth/logout', { method: 'POST' }),
      stack.ctx
    );
    expect(logout.status).toBe(204);
    const cookie = cookieFrom(logout);
    expect(cookie).toContain('__Host-veilgate_session=');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).not.toContain('Domain=');
  });
});

describe('auth-origin main-callback handoff', () => {
  it('issues only a one-time code on verify and sets the host-only session at the main bridge', async () => {
    const config = makeConfig();
    const stack = await makeAuthStack({
      config,
      store: resourceStore(),
      modules: [resourceModule()]
    });
    const verify = await handle(
      authRequest('/_auth/verify', {
        method: 'POST',
        body: { token: 'good', next: '/files/a' }
      }),
      stack.ctx
    );
    expect(verify.status).toBe(200);
    expect(cookieFrom(verify)).toBe('');
    const payload = await verify.json();
    expect(payload).toMatchObject({
      next: 'https://main.example/files/a',
      sub: 'alice',
      jti: 'jti-good'
    });
    expect(typeof payload.loginCode).toBe('string');
    expect(payload.loginCode.length).toBeGreaterThan(20);
    expect(payload.loginCode.split('.')).toHaveLength(1);
    expect(payload.session).toBeUndefined();
    expect(payload.exp).toBeUndefined();

    const complete = await handle(
      mainRequest(
        `/_auth/complete?code=${encodeURIComponent(payload.loginCode)}`
      ),
      stack.ctx
    );
    expect(complete.status).toBe(200);
    const cookie = cookieFrom(complete);
    expect(cookie).toContain('__Host-veilgate_session=');
    expect(cookie).not.toContain('Domain=');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    const page = await complete.text();
    expect(page).toContain('href="https://main.example/files/a"');
    expect(page).not.toContain('<script');
    expect(page).not.toContain('loginCode');
    expect(page).not.toMatch(/\son[a-z]+\s*=/i);

    const resource = await handle(
      mainRequest('/files/a', {
        cookie: `${config.sessionCookieName}=${cookieValue(cookie)}`
      }),
      stack.ctx
    );
    expect(resource.status).toBe(200);
    expect(await resource.text()).toBe('protected');

    // Replaying the same code must be rejected and must not set a cookie.
    const replay = await handle(
      mainRequest(
        `/_auth/complete?code=${encodeURIComponent(payload.loginCode)}`
      ),
      stack.ctx
    );
    expect(replay.status).toBe(401);
    expect(cookieFrom(replay)).toBe('');
    expect(await replay.text()).not.toContain(cookie);
  });

  it('rejects browser calls and wrong bridge credentials without consuming the code', async () => {
    const config = makeConfig();
    const stack = await makeAuthStack({ config });
    const verify = await handle(
      authRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } }),
      stack.ctx
    );
    const payload = await verify.json();
    const direct = await handle(
      authRequest('/_auth/exchange', {
        method: 'POST',
        body: { code: payload.loginCode }
      }),
      stack.ctx
    );
    expect(direct.status).toBe(401);
    expect(await direct.json()).toMatchObject({ error: 'bridge-unauthorized' });
    const wrong = await handle(
      authRequest('/_auth/exchange', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-secret' },
        body: { code: payload.loginCode }
      }),
      stack.ctx
    );
    expect(wrong.status).toBe(401);
    const complete = await handle(
      mainRequest(`/_auth/complete?code=${encodeURIComponent(payload.loginCode)}`),
      stack.ctx
    );
    expect(complete.status).toBe(200);
    expect(cookieFrom(complete)).toContain('__Host-veilgate_session=');
  });

  it('rejects expired codes and codes returned with a wrong audience/issuer', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    let recordOverride: Record<string, unknown> | undefined;
    const originalStore = new MemoryObjectStore();
    const stack = await makeAuthStack({
      config,
      keys,
      store: originalStore
    });
    // Use a fresh stack with a custom code store through a direct auth runtime.
    const customAuth = createAuthRuntime({
      config,
      login: fakeLogin(),
      signingKey: keys.privateKey,
      authReader: originalStore,
      authWriter: originalStore,
      bridgeCredential: 'bridge-secret',
      codeStore: {
        async issue(record) {
          recordOverride = record;
          return { code: 'custom-code', expiresAt: record.exp };
        },
        async consume() {
          return recordOverride as never;
        }
      }
    });
    const verify = await customAuth.handle(
      authRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } }),
      new URL('https://auth.main.example/_auth/verify'),
      stack.ctx
    );
    expect(verify.status).toBe(200);
    expect((await verify.json()).loginCode).toBe('custom-code');

    recordOverride = { ...(recordOverride ?? {}), aud: 'https://evil.example' };
    const bridge = createAuthBridge({
      config,
      sessionVerifyKeys: [keys.publicSpki],
      bridgeCredential: 'bridge-secret'
    });
    const exchangeCtx = makeContext({
      config,
      store: originalStore,
      verifyKeys: [keys.publicSpki],
      now: NOW
    });
    Object.defineProperty(exchangeCtx, 'now', { value: () => stack.clock.now });
    const ctxWithWrong = {
      ...stack.ctx,
      authBridge: bridge,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : (input as Request).url);
        const request = new Request(url.toString(), init);
        return customAuth.handle(request, url, exchangeCtx);
      }) as typeof fetch
    };
    const rejected = await handle(
      mainRequest('/_auth/complete?code=custom-code'),
      ctxWithWrong
    );
    expect(rejected.status).toBe(401);
    expect(cookieFrom(rejected)).toBe('');

    // Issuer mismatch too.
    recordOverride = { ...(recordOverride ?? {}) };
    recordOverride.aud = 'https://main.example';
    recordOverride.iss = 'https://evil.example';
    const wrongIssuer = await handle(
      mainRequest('/_auth/complete?code=custom-code'),
      ctxWithWrong
    );
    expect(wrongIssuer.status).toBe(401);

    // An expired code (fake store returns exp in the past).
    recordOverride = {
      ...recordOverride,
      iss: 'https://auth.main.example',
      exp: NOW - 1
    };
    const expired = await handle(
      mainRequest('/_auth/complete?code=custom-code'),
      ctxWithWrong
    );
    expect(expired.status).toBe(401);
  });

  it('returns 400 for a missing code, requires GET, and reserves unknown bridge paths', async () => {
    const stack = await makeAuthStack({ config: makeConfig() });
    const missing = await handle(mainRequest('/_auth/complete'), stack.ctx);
    expect(missing.status).toBe(400);
    expect(cookieFrom(missing)).toBe('');
    const wrongMethod = await handle(
      mainRequest('/_auth/complete?code=x', { method: 'POST' }),
      stack.ctx
    );
    expect(wrongMethod.status).toBe(405);
    const unknown = await handle(mainRequest('/_auth/nope'), stack.ctx);
    expect(unknown.status).toBe(404);
    const mainVerify = await handle(
      mainRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } }),
      stack.ctx
    );
    expect(mainVerify.status).toBe(404);
    expect(cookieFrom(mainVerify)).toBe('');
    const authOriginNonAuth = await handle(authRequest('/files/a'), stack.ctx);
    expect(authOriginNonAuth.status).toBe(404);
  });

  it('clears the main host-only cookie at the bridge and gives a main-callback logout link at auth', async () => {
    const stack = await makeAuthStack({ config: makeConfig() });
    const logout = await handle(
      mainRequest('/_auth/logout', { method: 'POST' }),
      stack.ctx
    );
    expect(logout.status).toBe(204);
    const cookie = cookieFrom(logout);
    expect(cookie).toContain('__Host-veilgate_session=');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).not.toContain('Domain=');
    const authLogout = await handle(
      authRequest('/_auth/logout', { method: 'POST' }),
      stack.ctx
    );
    expect(authLogout.status).toBe(200);
    expect(cookieFrom(authLogout)).toBe('');
    const body = await authLogout.json();
    expect(body.logout).toEqual({
      method: 'POST',
      url: 'https://main.example/_auth/logout'
    });
    const authLogoutGet = await handle(authRequest('/_auth/logout'), stack.ctx);
    expect(authLogoutGet.status).toBe(405);
  });

  it('maps exchange network failures, malformed responses, and invalid session tokens to explicit bridge errors without cookies', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const failingStack = await makeAuthStack({
      config,
      keys,
      exchangeFetch: async () => {
        throw new Error('network down');
      }
    });
    const network = await handle(
      mainRequest('/_auth/complete?code=whatever'),
      failingStack.ctx
    );
    expect(network.status).toBe(503);
    expect(cookieFrom(network)).toBe('');

    const badJsonStack = await makeAuthStack({
      config,
      keys,
      exchangeFetch: async () => new Response('not json', { status: 200 })
    });
    const badJson = await handle(
      mainRequest('/_auth/complete?code=whatever'),
      badJsonStack.ctx
    );
    expect(badJson.status).toBe(502);
    expect(cookieFrom(badJson)).toBe('');

    const wrongAudToken = await import('@veilgate/core').then(({ issueSession }) =>
      issueSession(keys.privateKey, {
        sub: 'alice',
        jti: 'jti',
        now: NOW,
        maxAgeSeconds: 60,
        iss: 'https://auth.main.example',
        aud: 'https://evil.example'
      })
    );
    const wrongAudStack = await makeAuthStack({
      config,
      keys,
      exchangeFetch: async () =>
        new Response(
          JSON.stringify({ session: wrongAudToken, next: 'https://main.example/' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    });
    const wrongAud = await handle(
      mainRequest('/_auth/complete?code=whatever'),
      wrongAudStack.ctx
    );
    expect(wrongAud.status).toBe(502);
    expect(cookieFrom(wrongAud)).toBe('');

    const hugeStack = await makeAuthStack({
      config,
      keys,
      exchangeFetch: async () => new Response('x'.repeat(70_000), { status: 200 })
    });
    const huge = await handle(
      mainRequest('/_auth/complete?code=whatever'),
      hugeStack.ctx
    );
    expect(huge.status).toBe(502);
    expect(cookieFrom(huge)).toBe('');
  });
});

describe('auth-origin domain-cookie handoff', () => {
  it('sets a Domain cookie at auth, clears it at auth, and does not enable the callback bridge', async () => {
    const config = makeConfig('auth-origin', 'domain-cookie');
    const stack = await makeAuthStack({
      config,
      store: resourceStore(),
      modules: [resourceModule()]
    });
    const verify = await handle(
      authRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } }),
      stack.ctx
    );
    expect(verify.status).toBe(200);
    const cookie = cookieFrom(verify);
    expect(cookie).toContain('__Secure-veilgate_session=');
    expect(cookie).toContain('Domain=main.example');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).not.toContain('__Host-');
    const payload = await verify.json();
    expect(payload.loginCode).toBeUndefined();
    expect(payload.next).toBe('https://main.example/');
    const resource = await handle(
      mainRequest('/files/a', {
        cookie: `${config.sessionCookieName}=${cookieValue(cookie)}`
      }),
      stack.ctx
    );
    expect(resource.status).toBe(200);

    const authLogout = await handle(
      authRequest('/_auth/logout', { method: 'POST' }),
      stack.ctx
    );
    expect(authLogout.status).toBe(204);
    const cleared = cookieFrom(authLogout);
    expect(cleared).toContain('Domain=main.example');
    expect(cleared).toContain('Max-Age=0');

    const complete = await handle(
      mainRequest('/_auth/complete?code=x'),
      stack.ctx
    );
    expect(complete.status).toBe(404);
    const mainLogout = await handle(
      mainRequest('/_auth/logout', { method: 'POST' }),
      stack.ctx
    );
    expect(mainLogout.status).toBe(404);
  });
});

describe('auth topology safety', () => {
  it('assembles the auth runtime and bridge from env secret/public-key formats', async () => {
    const keys = await makeKeys();
    const store = new MemoryObjectStore();
    const config = makeConfig();
    const env = {
      SESSION_SIGNING_KEY: keys.privatePem,
      AUTH_BRIDGE_CREDENTIAL: 'bridge-secret',
      SESSION_VERIFY_KEYS: JSON.stringify([Buffer.from(keys.publicSpki).toString('base64')])
    };
    const auth = createAuthRuntimeFromEnv({
      env,
      config,
      login: fakeLogin(),
      authReader: store,
      authWriter: store
    });
    const bridge = createAuthBridgeFromEnv({ env, config });
    const exchangeCtx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      now: NOW
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      const request = new Request(url.toString(), init);
      return await auth.handle(request, url, exchangeCtx);
    }) as typeof fetch;
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      auth,
      authBridge: bridge,
      fetch: fetchImpl
    });
    const verify = await handle(
      authRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } }),
      ctx
    );
    expect(verify.status).toBe(200);
    const payload = await verify.json();
    const complete = await handle(
      mainRequest(`/_auth/complete?code=${encodeURIComponent(payload.loginCode)}`),
      ctx
    );
    expect(complete.status).toBe(200);
    expect(cookieFrom(complete)).toContain('__Host-veilgate_session=');

    expect(() =>
      createAuthRuntimeFromEnv({
        env: {},
        config,
        login: fakeLogin(),
        authReader: store,
        authWriter: store
      })
    ).toThrow();
  });

  it('refuses same-origin with a reusable-secret login when resources may execute scripts', async () => {
    const keys = await makeKeys();
    const login = {
      credentialCustody: 'origin-local-reusable-secret' as const,
      async verifyLogin() {
        return { sub: 'alice', jti: 'jti', method: 'reusable' };
      }
    };
    expect(() =>
      createAuthRuntime({
        config: makeConfig('same-origin'),
        login,
        signingKey: keys.privateKey,
        authReader: new MemoryObjectStore(),
        authWriter: new MemoryObjectStore()
      })
    ).toThrow();
    // The caller must create keys before the synchronous create call; this is
    // covered more directly by the Veilgate certificate login adapter test.
  });

  it('requires a bridge credential for main-callback at runtime construction', async () => {
    const keys = await makeKeys();
    const config = makeConfig();
    expect(() =>
      createAuthRuntime({
        config,
        login: fakeLogin(),
        signingKey: keys.privateKey,
        authReader: new MemoryObjectStore(),
        authWriter: new MemoryObjectStore()
      })
    ).toThrow();
    expect(() =>
      createAuthBridge({
        config,
        sessionVerifyKeys: [keys.publicSpki]
      })
    ).toThrow();
  });
});
