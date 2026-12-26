import { describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  handle,
  unifiedNotFound,
  type ResourceModule,
  type Resolution,
  type RuntimeContext
} from '@veilgate/core';
import {
  MAIN_HOST,
  NOW,
  makeConfig,
  makeContext,
  makeCookie,
  makeKeys,
  type TestKeyMaterial
} from './helpers.js';

function countingModule(
  resolution: Resolution,
  mounts: readonly string[] = ['/files']
): ResourceModule & { calls: number } {
  const module = {
    name: 'test-module',
    mounts,
    calls: 0,
    async resolve(): Promise<Resolution> {
      module.calls += 1;
      return resolution;
    }
  };
  return module;
}

function request(
  path: string,
  options: { method?: string; host?: string; protocol?: string; cookie?: string; headers?: Record<string, string> } = {}
): Request {
  const host = options.host ?? MAIN_HOST;
  const protocol = options.protocol ?? 'https';
  return new Request(`${protocol}://${host}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {})
    }
  });
}

function fakeAuth(counter: { calls: number }): RuntimeContext['auth'] {
  return {
    async handle(_request, url) {
      counter.calls += 1;
      return new Response(`auth:${url.pathname}`, { status: 200 });
    }
  };
}

function fakeBridge(counter: { calls: number }): RuntimeContext['authBridge'] {
  return {
    async handle(_request, url) {
      counter.calls += 1;
      return new Response(`bridge:${url.pathname}`, { status: 200 });
    }
  };
}

describe('gate and auth-handler ordering', () => {
  it('returns the same 404 for missing session across paths, methods, and If-None-Match without touching storage', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': { body: 'secret bytes', contentType: 'text/plain' }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/a.txt', contentType: 'text/plain' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const baseline = await unifiedNotFound(config).text();
    const requests = [
      request('/files/a.txt'),
      request('/files/missing'),
      request('/files/a.txt', { method: 'HEAD' }),
      request('/files/a.txt', { method: 'POST' }),
      request('/files/a.txt', { headers: { 'if-none-match': '*' } }),
      request('/'),
      request('/files/a.txt', { cookie: 'veilgate_session=not-a-token' })
    ];
    for (const item of requests) {
      const response = await handle(item, ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('etag')).toBeNull();
    }
    expect(module.calls).toBe(0);
    expect(store.readCount).toBe(0);
  });

  it('runs the session check before resource resolution and supports cache policy/conditional requests', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': { body: 'secret bytes', contentType: 'text/plain' },
        'files/b.bin': { body: 'immutable bytes', contentType: 'application/octet-stream' }
      }
    });
    const module = countingModule({ kind: 'object', key: 'files/a.txt' }, ['/files']);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const cookie = await makeCookie(keys, config);
    const response = await handle(request('/files/a.txt', { cookie }), ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('secret bytes');
    const cacheControl = response.headers.get('cache-control') ?? '';
    expect(cacheControl).toBe('private, no-cache');
    expect(cacheControl).not.toContain('public');
    expect(response.headers.get('vary')).toContain('Cookie');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('script-src');
    expect(response.headers.get('etag')).toMatch(/^"vg-[0-9a-f]{32}"$/);
    expect(response.headers.get('content-length')).toBe(String('secret bytes'.length));
    expect(module.calls).toBe(1);
    expect(store.readCount).toBe(1);

    const etag = response.headers.get('etag')!;
    const notModified = await handle(
      request('/files/a.txt', { cookie, headers: { 'if-none-match': etag } }),
      ctx
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('etag')).toBe(etag);
    expect(notModified.headers.get('cache-control')).toBe('private, no-cache');
    expect(notModified.headers.get('vary')).toContain('Cookie');
    expect(notModified.headers.get('content-security-policy')).toBe(
      response.headers.get('content-security-policy')
    );

    const head = await handle(request('/files/a.txt', { cookie, method: 'HEAD' }), ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('etag')).toBe(etag);
    expect(head.headers.get('content-length')).toBe(String('secret bytes'.length));
    expect(head.headers.get('cache-control')).toBe('private, no-cache');

    const withIfNoneMatchNoSession = await handle(
      request('/files/a.txt', { headers: { 'if-none-match': etag } }),
      ctx
    );
    expect(withIfNoneMatchNoSession.status).toBe(404);
    expect(await withIfNoneMatchNoSession.text()).toBe(await unifiedNotFound(config).text());

    const post = await handle(request('/files/a.txt', { cookie, method: 'POST' }), ctx);
    expect(post.status).toBe(404);
    expect(module.calls).toBe(3); // GET, matching revalidation, and HEAD
  });

  it('honours the module cache policy and serves immutable resources privately', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: {
        'files/b.bin': { body: 'immutable bytes', contentType: 'application/octet-stream' }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/b.bin', cachePolicy: 'immutable' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(
      request('/files/b.bin', { cookie: await makeCookie(keys, config) }),
      ctx
    );
    expect(response.status).toBe(200);
    const cacheControl = response.headers.get('cache-control') ?? '';
    expect(cacheControl).toContain('private');
    expect(cacheControl).toContain('immutable');
    expect(cacheControl).not.toContain('public');
    expect(response.headers.get('vary')).toContain('Cookie');
  });

  it('maps not-found, module exceptions, missing objects, and store failures to the unified 404', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: {
        'files/present.txt': { body: 'present', contentType: 'text/plain' }
      }
    });
    const cookie = await makeCookie(keys, config);
    const baseline = await unifiedNotFound(config).text();
    const logs: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }> = [];

    for (const resolution of [
      { kind: 'not-found' } as const,
      { kind: 'object', key: 'files/missing.txt' } as const
    ]) {
      const module = countingModule(resolution, ['/files']);
      const ctx = makeContext({
        config,
        store,
        verifyKeys: [keys.publicSpki],
        modules: [module],
        logs
      });
      const response = await handle(request('/files/a', { cookie }), ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
    }

    const throwing: ResourceModule = {
      name: 'throwing',
      mounts: ['/files'],
      async resolve(): Promise<Resolution> {
        throw new Error('module bug');
      }
    };
    const throwingCtx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [throwing],
      logs
    });
    const thrown = await handle(request('/files/a', { cookie }), throwingCtx);
    expect(thrown.status).toBe(404);
    expect(await thrown.text()).toBe(baseline);

    store.setAvailable(false);
    const module = countingModule({ kind: 'object', key: 'files/present.txt' }, ['/files']);
    const unavailableCtx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module],
      logs
    });
    const unavailable = await handle(request('/files/a', { cookie }), unavailableCtx);
    expect(unavailable.status).toBe(404);
    expect(await unavailable.text()).toBe(baseline);
    expect(logs.some((entry) => entry.event === 'resource-read-failed')).toBe(true);
  });

  it('rejects a module that returns an _auth key or an external redirect', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const baseline = await unifiedNotFound(config).text();
    const store = new MemoryObjectStore({
      initial: {
        '_auth/secret': { body: 'auth secret', contentType: 'text/plain' },
        'files/a': { body: 'resource', contentType: 'text/plain' }
      }
    });
    const invalidKeys = ['_auth/secret', '_AUTH/secret', '../_auth/secret', 'files/../_auth/secret'];
    for (const key of invalidKeys) {
      const module = countingModule({ kind: 'object', key }, ['/files']);
      const ctx = makeContext({
        config,
        store,
        verifyKeys: [keys.publicSpki],
        modules: [module]
      });
      const response = await handle(request('/files/a', { cookie }), ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
    }
    for (const location of [
      'https://evil.example/',
      '//evil.example/',
      '\\evil',
      '/ok\u0000x'
    ]) {
      const module = countingModule({ kind: 'redirect', location }, ['/files']);
      const ctx = makeContext({
        config,
        store,
        verifyKeys: [keys.publicSpki],
        modules: [module]
      });
      const response = await handle(request('/files/a', { cookie }), ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
    }
  });

  it('allows authenticated same-origin redirects and synthetic resources', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore();
    const redirect = countingModule({ kind: 'redirect', location: '/next?a=1' }, ['/redirect']);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [redirect]
    });
    const response = await handle(request('/redirect', { cookie }), ctx);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/next?a=1');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const authRedirect = countingModule({ kind: 'redirect', location: '/_auth/verify' }, ['/auth-redirect']);
    const authRedirectCtx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [authRedirect]
    });
    const authRedirectResponse = await handle(
      request('/auth-redirect', { cookie }),
      authRedirectCtx
    );
    expect(authRedirectResponse.status).toBe(302);
    expect(authRedirectResponse.headers.get('location')).toBe('/_auth/verify');

    const synthetic = countingModule(
      { kind: 'synthetic', body: '<h1>shared</h1>', contentType: 'text/html; charset=utf-8' },
      ['/synthetic']
    );
    const syntheticCtx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [synthetic]
    });
    const syntheticResponse = await handle(request('/synthetic', { cookie }), syntheticCtx);
    expect(syntheticResponse.status).toBe(200);
    expect(await syntheticResponse.text()).toBe('<h1>shared</h1>');
    expect(syntheticResponse.headers.get('cache-control')).toBe('private, no-cache');
    expect(syntheticResponse.headers.get('vary')).toContain('Cookie');
  });

  it('sanitises download filenames and supports a deep _auth segment key', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore({
      initial: {
        'files/report.txt': { body: 'report', contentType: 'text/plain' }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/report.txt', download: 'report"bad\r\n.txt' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(request('/files/report.txt', { cookie }), ctx);
    expect(response.status).toBe(200);
    const disposition = response.headers.get('content-disposition') ?? '';
    expect(disposition).toContain('attachment;');
    expect(disposition).toContain('filename="report_bad.txt"');
    expect(disposition).not.toContain('\r');
    expect(disposition).not.toContain('\n');

    const deepStore = new MemoryObjectStore({
      initial: {
        'read/_auth/x': { body: 'deep', contentType: 'text/plain' }
      }
    });
    const deep = countingModule({ kind: 'object', key: 'read/_auth/x' }, ['/read']);
    const deepCtx = makeContext({
      config,
      store: deepStore,
      verifyKeys: [keys.publicSpki],
      modules: [deep]
    });
    const deepResponse = await handle(request('/read/_auth/x', { cookie }), deepCtx);
    expect(deepResponse.status).toBe(200);
    expect(await deepResponse.text()).toBe('deep');
  });

  it('emits no-script CSP for resources when resources may not execute scripts', async () => {
    const config = makeConfig('auth-origin', 'main-callback', {
      resourcesMayExecuteScripts: false
    });
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: { 'files/a.html': { body: '<p>static</p>', contentType: 'text/html' } }
    });
    const module = countingModule({ kind: 'object', key: 'files/a.html' }, ['/files']);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(
      request('/files/a.html', { cookie: await makeCookie(keys, config) }),
      ctx
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("script-src 'none'");
  });

  it('requires authentication for resource-like paths below a deep _auth segment', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore();
    const module = countingModule({ kind: 'not-found' }, ['/read']);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(request('/read/_auth/x'), ctx);
    expect(response.status).toBe(404);
    expect(module.calls).toBe(0);
    expect(store.readCount).toBe(0);
  });

  it('re-scopes the reader handed to resource modules even if the context was mis-wired', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: { '_auth/secret': { body: 'HACKED', contentType: 'text/plain' } }
    });
    const module = {
      name: 'misbehaving',
      mounts: ['/files'],
      async resolve(ctx: { reader: { get(key: string): Promise<unknown> } }): Promise<Resolution> {
        try {
          await ctx.reader.get('_auth/secret');
          return {
            kind: 'synthetic',
            body: 'HACKED',
            contentType: 'text/plain'
          };
        } catch {
          return { kind: 'not-found' };
        }
      }
    };
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    // Deliberately violate the context contract.
    ctx.resourceReader = store;
    const response = await handle(
      request('/files/a', { cookie: await makeCookie(keys, config) }),
      ctx
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('HACKED');
  });
});

describe('cache options and validators', () => {
  it('serves structured private cache policies and rejects malformed ones', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const baseline = await unifiedNotFound(config).text();

    for (const [policy, expected] of [
      [{ maxAgeSeconds: 120 }, 'private, max-age=120'],
      [{ maxAgeSeconds: 120, immutable: true }, 'private, max-age=120, immutable'],
      [
        { maxAgeSeconds: 120, staleWhileRevalidateSeconds: 30 },
        'private, max-age=120, stale-while-revalidate=30'
      ]
    ] as const) {
      const module = countingModule(
        {
          kind: 'synthetic',
          body: 'cached',
          contentType: 'text/plain',
          cachePolicy: policy
        },
        ['/files']
      );
      const ctx = makeContext({
        config,
        store: new MemoryObjectStore(),
        verifyKeys: [keys.publicSpki],
        modules: [module]
      });
      const response = await handle(request('/files/a', { cookie }), ctx);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(expected);
      expect(response.headers.get('cache-control')).not.toContain('public');
      expect(response.headers.get('vary')).toContain('Cookie');
    }

    const invalid = countingModule(
      {
        kind: 'synthetic',
        body: 'cached',
        contentType: 'text/plain',
        cachePolicy: { maxAgeSeconds: 0 }
      },
      ['/files']
    );
    const invalidCtx = makeContext({
      config,
      store: new MemoryObjectStore(),
      verifyKeys: [keys.publicSpki],
      modules: [invalid]
    });
    const rejected = await handle(request('/files/a', { cookie }), invalidCtx);
    expect(rejected.status).toBe(404);
    expect(await rejected.text()).toBe(baseline);
    expect(rejected.headers.get('etag')).toBeNull();
  });

  it('uses a trusted stored ETag for GET and HEAD without reading the body when it can', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': {
          body: 'secret bytes',
          contentType: 'text/plain',
          etag: 'stored-tag-1'
        }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/a.txt', etag: 'stored' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });

    store.clearReadLog();
    const first = await handle(request('/files/a.txt', { cookie }), ctx);
    expect(first.status).toBe(200);
    expect(first.headers.get('etag')).toBe('"stored-tag-1"');
    expect(await first.text()).toBe('secret bytes');
    expect(store.readLog.map((entry) => entry.method)).toEqual(['get']);

    store.clearReadLog();
    const revalidated = await handle(
      request('/files/a.txt', {
        cookie,
        headers: { 'if-none-match': '"stored-tag-1"' }
      }),
      ctx
    );
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe('');
    expect(revalidated.headers.get('etag')).toBe('"stored-tag-1"');
    expect(revalidated.headers.get('cache-control')).toBe('private, no-cache');
    expect(revalidated.headers.get('vary')).toContain('Cookie');
    expect(store.readLog.map((entry) => entry.method)).toEqual(['head']);

    store.clearReadLog();
    const stale = await handle(
      request('/files/a.txt', {
        cookie,
        headers: { 'if-none-match': '"some-other-tag"' }
      }),
      ctx
    );
    expect(stale.status).toBe(200);
    expect(stale.headers.get('etag')).toBe('"stored-tag-1"');
    expect(store.readLog.map((entry) => entry.method)).toEqual(['head', 'get']);

    store.clearReadLog();
    const head = await handle(
      request('/files/a.txt', { cookie, method: 'HEAD' }),
      ctx
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('etag')).toBe('"stored-tag-1"');
    expect(head.headers.get('content-length')).toBe(String('secret bytes'.length));
    expect(store.readLog.map((entry) => entry.method)).toEqual(['head']);
  });

  it('falls back to hashing when a stored ETag is absent or unsafe', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': {
          body: 'secret bytes',
          contentType: 'text/plain',
          etag: 'bad"tag'
        }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/a.txt', etag: 'stored' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });

    store.clearReadLog();
    const first = await handle(request('/files/a.txt', { cookie }), ctx);
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"vg-[0-9a-f]{32}"$/);
    expect(store.readLog.map((entry) => entry.method)).toEqual(['get']);

    store.clearReadLog();
    const revalidated = await handle(
      request('/files/a.txt', {
        cookie,
        headers: { 'if-none-match': etag as string }
      }),
      ctx
    );
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('etag')).toBe(etag);
    expect(store.readLog.map((entry) => entry.method)).toEqual(['head', 'get']);
  });

  it('allows ETag mode none without offering a validator or a 304', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': {
          body: 'secret bytes',
          contentType: 'text/plain',
          etag: 'stored-tag-1'
        }
      }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/a.txt', etag: 'none' },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });

    const response = await handle(
      request('/files/a.txt', {
        cookie,
        headers: { 'if-none-match': '*' }
      }),
      ctx
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(await response.text()).toBe('secret bytes');
  });

  it('rejects an unknown ETag mode before touching storage', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const store = new MemoryObjectStore({
      initial: { 'files/a.txt': { body: 'secret bytes', contentType: 'text/plain' } }
    });
    const module = countingModule(
      { kind: 'object', key: 'files/a.txt', etag: 'public' as never },
      ['/files']
    );
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    store.clearReadLog();
    const response = await handle(request('/files/a.txt', { cookie }), ctx);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await unifiedNotFound(config).text());
    expect(response.headers.get('etag')).toBeNull();
    expect(store.readLog).toEqual([]);
  });
});

describe('auth route ownership and transport policy', () => {
  it('routes all auth-path methods to auth on the auth origin and never serves resources there', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore();
    const module = countingModule({ kind: 'object', key: 'files/a' }, ['/files']);
    const auth = { calls: 0 };
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module],
      auth: fakeAuth(auth)
    });
    for (const method of ['GET', 'POST', 'HEAD', 'OPTIONS', 'DELETE', 'PATCH']) {
      const response = await handle(
        request('/_auth/anything', { host: 'auth.main.example', method }),
        ctx
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('auth:/_auth/anything');
    }
    expect(auth.calls).toBe(6);
    const notAuth = await handle(request('/files/a', { host: 'auth.main.example' }), ctx);
    expect(notAuth.status).toBe(404);
    expect(module.calls).toBe(0);
    expect(store.readCount).toBe(0);
  });

  it('routes main-origin _auth paths to the same-origin auth module or bridge, never to resources', async () => {
    const sameConfig = makeConfig('same-origin');
    const auth = { calls: 0 };
    const store = new MemoryObjectStore();
    const sameCtx = makeContext({
      config: sameConfig,
      store,
      auth: fakeAuth(auth),
      modules: [countingModule({ kind: 'object', key: 'files/a' }, ['/files'])]
    });
    const same = await handle(
      request('/_auth/verify', { cookie: await makeCookie(await makeKeys(), sameConfig), method: 'POST' }),
      sameCtx
    );
    expect(same.status).toBe(200);
    expect(await same.text()).toBe('auth:/_auth/verify');
    expect(auth.calls).toBe(1);

    const bridge = { calls: 0 };
    const mainAuth = { calls: 0 };
    const bridgeCtx = makeContext({
      config: makeConfig(),
      store,
      auth: fakeAuth(mainAuth),
      authBridge: fakeBridge(bridge),
      modules: [countingModule({ kind: 'object', key: 'files/a' }, ['/files'])]
    });
    const bridged = await handle(
      request('/_auth/complete', { cookie: 'whatever', method: 'POST' }),
      bridgeCtx
    );
    expect(bridged.status).toBe(200);
    expect(await bridged.text()).toBe('bridge:/_auth/complete');
    expect(bridge.calls).toBe(1);
    expect(mainAuth.calls).toBe(0);
    expect(store.readCount).toBe(0);
  });

  it('fails closed when the configured auth handler is absent', async () => {
    const config = makeConfig('same-origin');
    const ctx = makeContext({
      config,
      store: new MemoryObjectStore(),
      modules: []
    });
    const response = await handle(request('/_auth/verify', { method: 'POST' }), ctx);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await unifiedNotFound(config).text());
  });

  it('applies transport policy before auth routing and classification', async () => {
    const config = makeConfig();
    const store = new MemoryObjectStore();
    const auth = { calls: 0 };
    const ctx = makeContext({
      config,
      store,
      auth: fakeAuth(auth),
      modules: []
    });
    const baseline = await unifiedNotFound(config).text();
    const cases = [
      request('/_auth/verify', { host: 'auth.main.example', protocol: 'http' }),
      request('/_auth/verify', { host: 'other.example' }),
      request('/_auth/verify', { host: 'deploy--preview.netlify.app' }),
      request('/files/a', { host: 'deploy--preview.pages.dev' }),
      request('/_auth%2Fverify', { host: 'auth.main.example' }),
      request('/_auth/%2e%2e/verify', { host: 'auth.main.example' })
    ];
    for (const item of cases) {
      const response = await handle(item, ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
    }
    expect(auth.calls).toBe(0);
    expect(store.readCount).toBe(0);
  });

  it('serves both configured hosts over HTTPS and strips only the port for matching', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const store = new MemoryObjectStore({
      initial: { 'files/a': { body: 'ok', contentType: 'text/plain' } }
    });
    const auth = { calls: 0 };
    const bridge = { calls: 0 };
    const module = countingModule({ kind: 'object', key: 'files/a' }, ['/files']);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      auth: fakeAuth(auth),
      authBridge: fakeBridge(bridge),
      modules: [module]
    });
    const principal = await makeCookie(keys, config);
    const withPort = await handle(
      request('/files/a', { host: `${MAIN_HOST}:8443`, cookie: principal }),
      ctx
    );
    expect(withPort.status).toBe(200);
    const authWithPort = await handle(
      request('/_auth/verify', { host: 'auth.main.example:8443' }),
      ctx
    );
    expect(authWithPort.status).toBe(200);
    expect(await authWithPort.text()).toBe('auth:/_auth/verify');
  });

  it('does not log cookie tokens or resource bytes', async () => {
    const config = makeConfig();
    const keys = await makeKeys();
    const logs: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }> = [];
    const store = new MemoryObjectStore({
      initial: { 'files/secret': { body: 'SUPER SECRET RESOURCE', contentType: 'text/plain' } }
    });
    const module = {
      name: 'bad',
      mounts: ['/files'],
      async resolve(): Promise<Resolution> {
        throw new Error('SUPER SECRET RESOURCE');
      }
    };
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module],
      logs
    });
    const cookie = await makeCookie(keys, config);
    await handle(request('/files/secret', { cookie }), ctx);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('SUPER SECRET RESOURCE');
    expect(serialized).not.toContain(cookie);
    expect(serialized).not.toContain('secret');
  });
});
