import {
  MemoryObjectStore,
  type ObjectStore,
  type DeploymentConfig,
  type ResourceModule,
  type RuntimeContext
} from '@veilgate/core';
import {
  createAuthBridge,
  createAuthRuntime,
  LoginError,
  type AuthBridgeRuntime,
  type AuthRuntime,
  type LoginMethod
} from '@veilgate/auth';
import {
  NOW,
  issueTestToken,
  makeConfig,
  makeContext,
  makeKeys,
  type TestKeyMaterial
} from '../../core/test/helpers.js';

export { issueTestToken, makeConfig, makeContext, makeKeys, NOW };
export type { TestKeyMaterial };

export function fakeLogin(): LoginMethod {
  return {
    credentialCustody: 'external-authenticator',
    async verifyLogin(input) {
      if (typeof input.body !== 'object' || input.body === null) {
        throw new LoginError(400, 'bad-request', 'body must be an object');
      }
      const token = (input.body as { token?: unknown }).token;
      if (token === 'good') {
        return { sub: 'alice', jti: 'jti-good', method: 'fake' };
      }
      if (token === 'good2') {
        return { sub: 'bob', jti: 'jti-good2', method: 'fake' };
      }
      if (token === 'unavailable') {
        throw new LoginError(503, 'login-unavailable', 'login unavailable');
      }
      if (token === 'crash') {
        throw new Error('internal detail that must not leak');
      }
      throw new LoginError(401, 'bad-credential', 'credential rejected');
    }
  };
}

export interface AuthStackOptions {
  config: DeploymentConfig;
  store?: ObjectStore;
  login?: LoginMethod;
  keys?: TestKeyMaterial;
  modules?: readonly ResourceModule[];
  bridgeCredential?: string | null;
  clock?: { now: number };
  logs?: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }>;
  exchangeFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  signingKid?: string;
}

export interface AuthStack {
  config: DeploymentConfig;
  store: ObjectStore;
  keys: TestKeyMaterial;
  clock: { now: number };
  auth: AuthRuntime;
  bridge?: AuthBridgeRuntime;
  ctx: RuntimeContext;
  logs: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }>;
}

export async function makeAuthStack(options: AuthStackOptions): Promise<AuthStack> {
  const keys = options.keys ?? (await makeKeys());
  const store = options.store ?? new MemoryObjectStore();
  const login = options.login ?? fakeLogin();
  const clock = options.clock ?? { now: NOW };
  const logs = options.logs ?? [];
  const bridgeCredential =
    options.bridgeCredential === undefined ? 'bridge-secret' : options.bridgeCredential;
  const isMainCallback =
    options.config.topology.mode === 'auth-origin' &&
    options.config.topology.sessionHandoff === 'main-callback';

  const auth = createAuthRuntime({
    config: options.config,
    login,
    signingKey: keys.privateKey,
    ...(options.signingKid ? { signingKid: options.signingKid } : {}),
    authReader: store,
    authWriter: store,
    ...(isMainCallback && bridgeCredential ? { bridgeCredential } : {})
  });

  // Context used only for invoking the auth handler from the exchange fetch.
  const exchangeCtx = makeContext({
    config: options.config,
    store,
    now: clock.now,
    logs,
    verifyKeys: [keys.publicSpki]
  }) as RuntimeContext;
  // Keep the clock mutable.
  Object.defineProperty(exchangeCtx, 'now', { value: () => clock.now });

  let fetchImpl: typeof fetch;
  if (options.exchangeFetch) {
    fetchImpl = options.exchangeFetch as typeof fetch;
  } else {
    fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (!url.pathname.startsWith('/_auth/exchange')) {
        throw new Error('unexpected outbound fetch');
      }
      const request =
        input instanceof Request ? new Request(input, init) : new Request(url.toString(), init);
      return await auth.handle(request, url, exchangeCtx);
    }) as typeof fetch;
  }

  let bridge: AuthBridgeRuntime | undefined;
  if (options.config.topology.mode === 'auth-origin') {
    bridge = createAuthBridge({
      config: options.config,
      sessionVerifyKeys: [keys.publicSpki],
      ...(bridgeCredential ? { bridgeCredential } : {})
    });
  }

  const ctx = makeContext({
    config: options.config,
    store,
    verifyKeys: [keys.publicSpki],
    modules: options.modules ?? [],
    now: clock.now,
    logs,
    fetch: fetchImpl,
    auth,
    ...(bridge ? { authBridge: bridge } : {})
  });
  // The helper may have captured the initial number; make every component see
  // the same mutable clock.
  Object.defineProperty(ctx, 'now', { value: () => clock.now });

  return {
    config: options.config,
    store,
    keys,
    clock,
    auth,
    ...(bridge ? { bridge } : {}),
    ctx,
    logs
  };
}

export function request(
  path: string,
  options: {
    method?: string;
    host?: string;
    protocol?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {}
): Request {
  const host = options.host ?? (options.protocol === 'http' ? 'main.example' : 'main.example');
  const protocol = options.protocol ?? 'https';
  const headers: Record<string, string> = {
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.headers ?? {})
  };
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  return new Request(`${protocol}://${host}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(body !== undefined ? { body } : {})
  });
}

export function authRequest(
  path: string,
  options: Omit<Parameters<typeof request>[1], 'host'> & { host?: string } = {}
): Request {
  return request(path, { ...options, host: options.host ?? 'auth.main.example' });
}

export function mainRequest(
  path: string,
  options: Omit<Parameters<typeof request>[1], 'host'> & { host?: string } = {}
): Request {
  return request(path, { ...options, host: options.host ?? 'main.example' });
}
