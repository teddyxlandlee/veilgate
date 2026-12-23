import { beforeAll, describe, expect, it } from 'vitest';
import { unifiedNotFound } from '@veilgate/core';
import {
  BASE_ENV,
  authRequest,
  cookieHeaderFrom,
  mainRequest,
  makePlatformFixture,
  type PlatformFixture
} from './platform-fixture.js';
import type { CacheLike } from '@veilgate/core';

export interface AdapterCallContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface PlatformAdapterUnderTest {
  name: string;
  cdnHeaderNames: readonly string[];
  previewHost: string;
  previewAuthHost: string;
  makeCall: (
    fixture: PlatformFixture,
    env: Readonly<Record<string, string | undefined>>,
    options: {
      now: () => number;
      log: (event: string, fields?: Record<string, string | number | boolean | undefined>) => void;
      cache?: CacheLike | null;
    }
  ) => (request: Request, context?: AdapterCallContext) => Promise<Response>;
}

export function runPlatformContract(adapter: PlatformAdapterUnderTest): void {
  describe(`${adapter.name} adapter contract`, () => {
    let fixture: PlatformFixture;
    beforeAll(async () => {
      fixture = await makePlatformFixture();
    });

    function call(
      env = BASE_ENV,
      context?: AdapterCallContext,
      cache?: CacheLike | null
    ) {
      const handler = adapter.makeCall(fixture, env, {
        now: () => fixture.clock.now,
        log: (event, fields) => fixture.logs.push({ event, ...(fields ? { fields } : {}) }),
        ...(cache !== undefined ? { cache } : {})
      });
      return (request: Request) => handler(request, context);
    }

    it('serves the auth panel itself and requires the main-callback handoff for the resource', async () => {
      fixture.store.clearReadLog();
      const request = call();

      const panel = await request(authRequest('/_auth/'));
      expect(panel.status).toBe(200);
      expect(panel.headers.get('cache-control')).toContain('public');
      expect(panel.headers.get('content-security-policy')).toContain("script-src 'self'");
      for (const name of adapter.cdnHeaderNames) {
        expect(panel.headers.get(name)).toBeNull();
      }
      const panelHtml = await panel.text();
      expect(panelHtml).toContain('/_auth/app.js');

      const configJs = await request(authRequest('/_auth/config.js'));
      expect(configJs.status).toBe(200);
      expect(configJs.headers.get('cache-control')).toBe('no-store');
      for (const name of adapter.cdnHeaderNames) {
        expect(configJs.headers.get(name)).toBe('no-store');
      }
      const configBody = await configJs.text();
      expect(configBody).not.toContain('bridge-secret');
      expect(configBody).not.toContain('PRIVATE KEY');

      const unauthenticated = await request(mainRequest('/files/a.txt'));
      expect(unauthenticated.status).toBe(404);
      expect(unauthenticated.headers.get('cache-control')).toBe('no-store');
      for (const name of adapter.cdnHeaderNames) {
        expect(unauthenticated.headers.get(name)).toBe('no-store');
      }
      const unauthenticatedBody = await unauthenticated.text();
      const baselineContext = fixture.createContext({
        bindings: BASE_ENV,
        env: BASE_ENV,
        readEnv: (name) => BASE_ENV[name],
        previewHostSuffixes: [],
        fetch: globalThis.fetch,
        now: () => fixture.clock.now,
        cache: null,
        log: () => undefined
      });
      expect(unauthenticatedBody).toBe(await unifiedNotFound(baselineContext.config).text());
      expect(fixture.store.readCount).toBe(0);

      const verify = await request(
        authRequest('/_auth/verify', { method: 'POST', body: { token: 'good' } })
      );
      expect(verify.status).toBe(200);
      expect(verify.headers.get('set-cookie')).toBeNull();
      for (const name of adapter.cdnHeaderNames) {
        expect(verify.headers.get(name)).toBe('no-store');
      }
      const verified = await verify.json();
      expect(typeof verified.loginCode).toBe('string');

      const complete = await request(
        mainRequest(`/_auth/complete?code=${encodeURIComponent(verified.loginCode)}`)
      );
      expect(complete.status).toBe(200);
      const setCookie = complete.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('__Host-veilgate_session=');
      expect(setCookie).not.toContain('Domain=');
      const page = await complete.text();
      expect(page).not.toContain('<script');
      expect(page).not.toContain('set-cookie');

      const resource = await request(
        mainRequest('/files/a.txt', cookieHeaderFrom(complete))
      );
      expect(resource.status).toBe(200);
      expect(await resource.text()).toBe('protected');
      expect(resource.headers.get('cache-control')).toBe('private, no-cache');
      expect(resource.headers.get('vary')).toContain('Cookie');
      for (const name of adapter.cdnHeaderNames) {
        expect(resource.headers.get(name)).toBe('no-store');
      }

      const replay = await request(
        mainRequest(`/_auth/complete?code=${encodeURIComponent(verified.loginCode)}`)
      );
      expect(replay.status).toBe(401);
      expect(replay.headers.get('set-cookie')).toBeNull();
    });

    it('fails closed with the same 404 for wrong hosts, HTTP, invalid cookies, and platform preview hosts', async () => {
      fixture.store.clearReadLog();
      const request = call();
      const failures: Response[] = [];

      const wrongHost = await request(
        new Request('https://evil.example/files/a.txt')
      );
      failures.push(wrongHost);
      const http = await request(new Request('http://main.example/files/a.txt'));
      failures.push(http);
      const badCookie = await request(
        new Request('https://main.example/files/a.txt', {
          headers: { cookie: '__Host-veilgate_session=not-a-token' }
        })
      );
      failures.push(badCookie);
      const preview = await request(
        new Request(`https://${adapter.previewHost}/_auth/`)
      );
      failures.push(preview);

      const previewEnv = {
        ...BASE_ENV,
        PUBLIC_HOST: adapter.previewHost,
        AUTH_HOST: adapter.previewAuthHost
      };
      const previewRequest = call(previewEnv);
      const previewAuthWithConfiguredHost = await previewRequest(
        new Request(`https://${adapter.previewAuthHost}/_auth/`)
      );

      const bodies: string[] = [];
      for (const response of failures) {
        expect(response.status).toBe(404);
        expect(response.headers.get('cache-control')).toBe('no-store');
        for (const name of adapter.cdnHeaderNames) {
          expect(response.headers.get(name)).toBe('no-store');
        }
        bodies.push(await response.text());
      }
      expect(new Set(bodies).size).toBe(1);
      // The preview-suffix deployment is a distinct deployment with its own
      // constant 404 body; it still must never serve auth or resources.
      expect(previewAuthWithConfiguredHost.status).toBe(404);
      expect(previewAuthWithConfiguredHost.headers.get('cache-control')).toBe('no-store');
      const previewBody = await previewAuthWithConfiguredHost.text();
      expect(previewBody).not.toContain('<script');
      const previewMain = await previewRequest(
        new Request(`https://${adapter.previewHost}/_auth/`)
      );
      expect(previewMain.status).toBe(404);
      expect(fixture.store.readCount).toBe(0);
    });

    it('passes platform env, cache, and waitUntil into the RuntimeContext services', async () => {
      fixture.seen.length = 0;
      const cache: CacheLike = {
        async match() {
          return undefined;
        },
        async put() {}
      };
      let waited = 0;
      const context = { waitUntil: () => { waited += 1; } };
      const env = { ...BASE_ENV, PUBLIC_HOST: 'main.example' };
      const request = call(env, context, cache);
      expect((await request(authRequest('/_auth/'))).status).toBe(200);
      expect(fixture.seen.length).toBeGreaterThan(0);
      const services = fixture.seen[fixture.seen.length - 1]!;
      expect(services.env).toEqual(env);
      expect(services.cache).toBe(cache);
      expect(services.previewHostSuffixes.length).toBeGreaterThan(0);
      if (services.waitUntil) {
        services.waitUntil(Promise.resolve());
        expect(waited).toBe(1);
      }
    });

    it('does not fall through to platform static hosting for unknown auth paths', async () => {
      const request = call();
      const unknown = await request(authRequest('/_auth/does-not-exist'));
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get('content-type')).toContain('application/json');
    });
  });
}
