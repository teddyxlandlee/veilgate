import { describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  ResourceRouter,
  handle,
  unifiedNotFound
} from '@veilgate/core';
import { FlatFilesModule } from '@veilgate/resources-flat';
import {
  makeConfig,
  makeContext,
  makeCookie,
  makeKeys
} from '../../core/test/helpers.js';

function setup(options: ConstructorParameters<typeof FlatFilesModule>[0] = {}) {
  const store = new MemoryObjectStore({
    initial: {
      'files/a.txt': { body: 'hello', contentType: 'text/plain' },
      'files/sub/pic.png': { body: 'png', contentType: 'image/png' },
      'files/unknown.bin': { body: 'binary', contentType: 'application/x-custom' },
      'public-root/hello.txt': { body: 'root', contentType: 'text/plain' }
    }
  });
  const module = new FlatFilesModule({
    mount: '/files',
    keyPrefix: 'files/',
    ...(options ?? {})
  });
  return { store, module };
}

function request(path: string, cookie?: string, host = 'main.example') {
  return new Request(`https://${host}${path}`, {
    headers: cookie ? { cookie } : {}
  });
}

describe('FlatFilesModule', () => {
  it('maps URL path segments to a resource key and content type', async () => {
    const { store, module } = setup();
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const cookie = await makeCookie(keys, config);
    const response = await handle(request('/files/a.txt', cookie), ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    const png = await handle(request('/files/sub/pic.png', cookie), ctx);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    // Unknown extensions fall back to stored metadata (not a hard-coded type).
    const unknown = await handle(request('/files/unknown.bin', cookie), ctx);
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get('content-type')).toBe('application/x-custom');
  });

  it('supports an encoded mount path consistent with classification', async () => {
    const { store, module } = setup();
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(
      request('/%66iles/a.txt', await makeCookie(keys, config)),
      ctx
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
  });

  it('rejects traversal and encoded separators without touching storage', async () => {
    const { store, module } = setup();
    const config = makeConfig();
    const keys = await makeKeys();
    const cookie = await makeCookie(keys, config);
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const baseline = await unifiedNotFound(config).text();
    for (const path of [
      '/files/../a.txt',
      '/files/%2e%2e/a.txt',
      '/files/a%2Fb',
      '/files/a%5Cb',
      '/files/a%00b'
    ]) {
      const response = await handle(request(path, cookie), ctx);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(baseline);
    }
    expect(store.readCount).toBe(0);
    const root = await handle(request('/files', cookie), ctx);
    expect(root.status).toBe(404);
    expect(await root.text()).toBe(baseline);
  });

  it('supports a root mount with a non-root key prefix', async () => {
    const store = new MemoryObjectStore({
      initial: { 'public-root/hello.txt': { body: 'root', contentType: 'text/plain' } }
    });
    const module = new FlatFilesModule({ mount: '/', keyPrefix: 'public-root/' });
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const response = await handle(
      request('/hello.txt', await makeCookie(keys, config)),
      ctx
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('root');
  });

  it('applies configured cache policies and ETag modes to its resolutions', async () => {
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': {
          body: 'hello',
          contentType: 'text/plain',
          etag: 'stored-tag'
        }
      }
    });
    const module = new FlatFilesModule({
      mount: '/files',
      keyPrefix: 'files/',
      cachePolicy: { maxAgeSeconds: 300 },
      etag: 'stored'
    });
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const cookie = await makeCookie(keys, config);
    const response = await handle(request('/files/a.txt', cookie), ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, max-age=300');
    expect(response.headers.get('etag')).toBe('"stored-tag"');
    expect(response.headers.get('vary')).toContain('Cookie');
  });

  it('validates cache/ETag options at construction', () => {
    expect(() => new FlatFilesModule({ cachePolicy: { maxAgeSeconds: 0 } })).toThrow();
    expect(() => new FlatFilesModule({ etag: 'public' as never })).toThrow();
  });

  it('serves a configured index file for directory requests', async () => {
    const store = new MemoryObjectStore({
      initial: {
        'site/index.html': { body: 'root index', contentType: 'text/html; charset=utf-8' },
        'site/sub/index.html': { body: 'sub index', contentType: 'text/html; charset=utf-8' },
        'site/sub/page.txt': { body: 'page', contentType: 'text/plain; charset=utf-8' }
      }
    });
    const module = new FlatFilesModule({
      mount: '/',
      keyPrefix: 'site/',
      indexFile: 'index.html'
    });
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [module]
    });
    const cookie = await makeCookie(keys, config);

    const root = await handle(request('/', cookie), ctx);
    expect(root.status).toBe(200);
    expect(await root.text()).toBe('root index');
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');

    const sub = await handle(request('/sub/', cookie), ctx);
    expect(sub.status).toBe(200);
    expect(await sub.text()).toBe('sub index');

    const page = await handle(request('/sub/page.txt', cookie), ctx);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('page');
  });

  it('validates the configured index file', () => {
    for (const indexFile of ['', '.', '..', '../index.html', 'a/b.html', 'a\\b.html', 'a\0b']) {
      expect(() => new FlatFilesModule({ indexFile })).toThrow();
    }
  });

  it('refuses _auth mounts/prefixes and router configuration that claims auth', () => {
    expect(() => new FlatFilesModule({ keyPrefix: '_auth/' })).toThrow();
    expect(() => new FlatFilesModule({ keyPrefix: '_AUTH/' })).toThrow();
    expect(() => new FlatFilesModule({ keyPrefix: '' })).toThrow();
    expect(() => new FlatFilesModule({ keyPrefix: '/files/' })).toThrow();
    expect(() => new FlatFilesModule({ mount: '/_auth' })).toThrow();
    expect(() =>
      new ResourceRouter([
        {
          name: 'evil',
          mounts: ['/_auth'],
          async resolve() {
            return { kind: 'not-found' as const };
          }
        }
      ])
    ).toThrow();
  });

  it('prefers the module with the longest mount', async () => {
    const store = new MemoryObjectStore({
      initial: {
        'files/a.txt': { body: 'general', contentType: 'text/plain' },
        'special/a.txt': { body: 'special', contentType: 'text/plain' }
      }
    });
    const general = new FlatFilesModule({ name: 'general', mount: '/files', keyPrefix: 'files/' });
    const special = new FlatFilesModule({ name: 'special', mount: '/files/special', keyPrefix: 'special/' });
    const router = new ResourceRouter([general, special]);
    const config = makeConfig();
    const keys = await makeKeys();
    const ctx = makeContext({
      config,
      store,
      verifyKeys: [keys.publicSpki],
      modules: [general, special]
    });
    expect(ctx.resourceRouter).toBeInstanceOf(ResourceRouter);
    const response = await handle(
      request('/files/special/a.txt', await makeCookie(keys, config)),
      ctx
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('special');
  });
});
