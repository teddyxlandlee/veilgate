/**
 * Cloudflare Pages Function gateway: transport checks, auth panel, session
 * bridge and Aliyun OSS protected resources all go through core `handle()`.
 *
 * The static part of the stack is reused per isolate and keyed by deployment
 * env; request-scoped services are supplied per call.
 */

import {
  checkTransport,
  roleOfHost,
  resolveDeploymentConfig,
  type CacheLike,
  type DeploymentConfig,
  type ObjectStore,
  type RuntimeContext
} from '@veilgate/core';
import {
  CLOUDFLARE_PREVIEW_HOST_SUFFIXES,
  createCloudflarePagesFunction,
  withPlatformHeaders,
  type CloudflarePagesHandler
} from '@veilgate/platform-cloudflare';
import {
  createRuntimeContext,
  createRuntimeStack,
  runtimeCacheKey,
  type RuntimeStack
} from './runtime.js';

export interface ExampleGatewayOptions {
  /** Override the OSS auth-state store (tests or a custom backend). */
  authStore?: ObjectStore;
  /** Override the OSS resource store (tests or a custom backend). */
  siteStore?: ObjectStore;
  /** Test/local override of Pages bindings. */
  env?: Readonly<Record<string, unknown>>;
  fetch?: typeof fetch;
  now?: () => number;
  cache?: CacheLike | null;
  log?: RuntimeContext['log'];
}

/** 302 the auth origin root to the login panel, after transport/host checks. */
export function redirectAuthRoot(request: Request, config: DeploymentConfig): Response | null {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  const url = new URL(request.url);
  if (url.pathname !== '/' && url.pathname !== '/index.html') return null;
  if (!checkTransport(url, config).ok) return null;
  if (roleOfHost(url.host, config) !== 'auth') return null;
  const target = new URL('/_auth/', url);
  target.search = url.search;
  return new Response(null, {
    status: 302,
    headers: {
      location: `${target.pathname}${target.search}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    }
  });
}

function stringEnv(bindings: Readonly<Record<string, unknown>>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(bindings)) {
    if (typeof value === 'string' && value !== '') out[name] = value;
  }
  return out;
}

export function createExampleGateway(options: ExampleGatewayOptions = {}): CloudflarePagesHandler {
  const { authStore, siteStore, ...platformOptions } = options;
  const overrides = {
    ...(authStore ? { authStore } : {}),
    ...(siteStore ? { siteStore } : {})
  };
  const cacheable = !authStore && !siteStore;
  let cachedKey: string | undefined;
  let cachedStack: Promise<RuntimeStack> | undefined;

  const pages = createCloudflarePagesFunction({
    ...platformOptions,
    createContext(services): Promise<RuntimeContext> {
      if (!cacheable) {
        return createRuntimeStack(services, overrides).then((stack) =>
          createRuntimeContext(stack, services)
        );
      }
      const key = runtimeCacheKey(services);
      if (cachedKey !== key) {
        cachedKey = key;
        cachedStack = createRuntimeStack(services).catch((error) => {
          cachedKey = undefined;
          cachedStack = undefined;
          throw error;
        });
      }
      return cachedStack!.then((stack) => createRuntimeContext(stack, services));
    }
  });

  return async (context) => {
    const bindings = options.env ?? context.env ?? {};
    let config: DeploymentConfig | undefined;
    try {
      config = resolveDeploymentConfig(stringEnv(bindings), {
        blockedHostSuffixes: CLOUDFLARE_PREVIEW_HOST_SUFFIXES
      });
    } catch {
      // Invalid config falls through to core, which returns the unified 404.
    }
    const redirect = config ? redirectAuthRoot(context.request, config) : null;
    if (redirect) return withPlatformHeaders(redirect);
    return await pages(context);
  };
}
