/**
 * Shared composition used by the platform adapter contract tests. It exercises
 * the real core, auth, bridge, and flat-file module; the platform packages
 * only supply their thin request/env/cache/header mappings.
 */

import {
  MemoryObjectStore,
  ResourceRouter,
  makeResourceReader,
  resolveDeploymentConfig,
  type CacheLike,
  type RuntimeContext
} from '@veilgate/core';
import { createAuthBridge, createAuthRuntime, LoginError } from '@veilgate/auth';
import { FlatFilesModule } from '@veilgate/resources-flat';
import {
  makeKeys,
  type TestKeyMaterial
} from '../packages/core/test/helpers.js';

export interface FixtureServices {
  bindings: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string | undefined>>;
  readEnv(name: string): string | undefined;
  previewHostSuffixes: readonly string[];
  fetch: typeof fetch;
  now: () => number;
  cache: CacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  log: RuntimeContext['log'];
}

export const BASE_ENV: Readonly<Record<string, string | undefined>> = Object.freeze({
  PUBLIC_HOST: 'main.example',
  AUTH_HOST: 'auth.main.example',
  AUTH_MODE: 'auth-origin',
  SESSION_HANDOFF: 'main-callback'
});

export interface PlatformFixture {
  store: MemoryObjectStore;
  sessionKeys: TestKeyMaterial;
  clock: { now: number };
  logs: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }>;
  seen: FixtureServices[];
  createContext(services: FixtureServices): RuntimeContext;
}

export async function makePlatformFixture(): Promise<PlatformFixture> {
  const store = new MemoryObjectStore({
    initial: {
      'files/a.txt': { body: 'protected', contentType: 'text/plain' },
      'files/pic.png': { body: 'png', contentType: 'image/png' }
    }
  });
  const sessionKeys = await makeKeys();
  const clock = { now: 1_800_000_000 };
  const logs: PlatformFixture['logs'] = [];
  const seen: FixtureServices[] = [];
  const contexts = new Map<string, RuntimeContext>();

  return {
    store,
    sessionKeys,
    clock,
    logs,
    seen,
    createContext(services: FixtureServices): RuntimeContext {
      seen.push(services);
      const login = {
        credentialCustody: 'external-authenticator' as const,
        async verifyLogin(input: { body: unknown }) {
          if (
            typeof input.body === 'object' &&
            input.body !== null &&
            (input.body as { token?: unknown }).token === 'good'
          ) {
            return { sub: 'alice', jti: 'jti-good', method: 'fake' };
          }
          throw new LoginError(401, 'bad-credential', 'credential rejected');
        }
      };
      const config = resolveDeploymentConfig(services.env, {
        blockedHostSuffixes: services.previewHostSuffixes,
        credentialCustody: login.credentialCustody
      });
      const cacheKey = `${JSON.stringify(config)}|${JSON.stringify(services.previewHostSuffixes)}`;
      const cached = contexts.get(cacheKey);
      if (cached) return cached;

      const auth = createAuthRuntime({
        config,
        login,
        signingKey: sessionKeys.privateKey,
        authReader: store,
        authWriter: store,
        bridgeCredential: 'bridge-secret'
      });
      const bridge = createAuthBridge({
        config,
        sessionVerifyKeys: [sessionKeys.publicSpki],
        bridgeCredential: 'bridge-secret'
      });

      let runtimeContext!: RuntimeContext;
      const exchangeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        );
        if (!url.pathname.startsWith('/_auth/exchange')) {
          throw new Error('unexpected outbound fetch');
        }
        const request =
          input instanceof Request ? new Request(input, init) : new Request(url.toString(), init);
        return await auth.handle(request, url, runtimeContext);
      }) as typeof fetch;

      runtimeContext = {
        config,
        env: services.env,
        secret: (name) => services.readEnv(name),
        fetch: exchangeFetch,
        now: services.now,
        cache: services.cache,
        ...(services.waitUntil ? { waitUntil: services.waitUntil } : {}),
        log: services.log,
        sessionVerifyKeys: [sessionKeys.publicSpki],
        resourceReader: makeResourceReader(store),
        resourceRouter: new ResourceRouter([
          new FlatFilesModule({ mount: '/files', keyPrefix: 'files/' })
        ]),
        auth,
        authBridge: bridge
      };
      contexts.set(cacheKey, runtimeContext);
      return runtimeContext;
    }
  };
}

export function mainRequest(path: string, cookie?: string): Request {
  return new Request(`https://main.example${path}`, {
    ...(cookie ? { headers: { cookie } } : {})
  });
}

export function authRequest(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Request {
  const headers = { ...(init.headers ?? {}) };
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://auth.main.example${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(body !== undefined ? { body } : {})
  });
}

export function cookieHeaderFrom(response: Response, name = '__Host-veilgate_session'): string {
  const setCookie = response.headers.get('set-cookie');
  if (!setCookie) throw new Error('response did not set the session cookie');
  const value = setCookie.split(';')[0]!.split('=').slice(1).join('=');
  return `${name}=${value}`;
}
