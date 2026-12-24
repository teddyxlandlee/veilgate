import { describe, expect, it } from 'vitest';
import {
  createNetlifyGateway,
  type PlatformServices
} from '@veilgate/platform-netlify';
import { runPlatformContract } from '../../../test-utils/platform-contract.js';
import {
  BASE_ENV,
  authRequest,
  mainRequest,
  makePlatformFixture,
  type PlatformFixture
} from '../../../test-utils/platform-fixture.js';

runPlatformContract({
  name: 'Netlify Edge',
  cdnHeaderNames: ['netlify-cdn-cache-control'],
  previewHost: 'site.netlify.app',
  previewAuthHost: 'auth.site.netlify.app',
  makeCall(fixture: PlatformFixture, env, options) {
    return (request, context) => {
      const handler = createNetlifyGateway({
        createContext: (services: PlatformServices) => fixture.createContext(services),
        env,
        now: options.now,
        log: options.log,
        ...(options.cache !== undefined ? { cache: options.cache } : {})
      });
      return handler(request, context);
    };
  }
});

describe('Netlify beforeHandle hook', () => {
  it('runs after the context is built and can short-circuit with a no-store response', async () => {
    const fixture = await makePlatformFixture();
    let calls = 0;
    const handler = createNetlifyGateway({
      env: BASE_ENV,
      cache: null,
      createContext: (services) => fixture.createContext(services),
      beforeHandle({ request, runtime }) {
        calls += 1;
        expect(runtime.config.topology.mode).toBe('auth-origin');
        if (new URL(request.url).pathname === '/early') {
          return new Response(null, {
            status: 302,
            headers: {
              location: '/_auth/',
              'cache-control': 'no-store'
            }
          });
        }
        return null;
      }
    });

    const early = await handler(mainRequest('/early'));
    expect(early.status).toBe(302);
    expect(early.headers.get('location')).toBe('/_auth/');
    expect(early.headers.get('netlify-cdn-cache-control')).toBe('no-store');
    expect(calls).toBe(1);

    const panel = await handler(authRequest('/_auth/'));
    expect(panel.status).toBe(200);
    expect(calls).toBe(2);
  });
});
