/**
 * The Netlify Edge Function gateway.
 *
 * `services.createContext` runs on every request. The expensive, static part
 * of the stack is cached per isolate and keyed by the deployment env; the
 * RuntimeContext itself is rebuilt so request-scoped services stay fresh.
 */

import {
  createNetlifyGateway,
  type NetlifyGatewayOptions
} from '@veilgate/platform-netlify';
import {
  checkTransport,
  roleOfHost,
  type ObjectStore,
  type RuntimeContext
} from '@veilgate/core';
import {
  createRuntimeContext,
  createRuntimeStack,
  runtimeCacheKey,
  type RuntimeStack
} from './runtime.js';

export interface ExampleGatewayOptions
  extends Omit<NetlifyGatewayOptions, 'createContext' | 'beforeHandle'> {
  /** Override the durable auth state store (tests or a custom backend). */
  authStore?: ObjectStore;
  /** Override the protected resource store. */
  siteStore?: ObjectStore;
}

/**
 * Send visitors who open the auth origin root to the panel. This is a
 * presentation redirect only: it applies after the same transport and host
 * checks as the core gate, so HTTP, preview hosts, and the main origin still
 * fall through to their normal behavior.
 */
function redirectAuthRoot(request: Request, runtime: RuntimeContext): Response | null {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;

  const url = new URL(request.url);
  if (url.pathname !== '/' && url.pathname !== '/index.html') return null;
  if (!checkTransport(url, runtime.config).ok) return null;
  if (roleOfHost(url.host, runtime.config) !== 'auth') return null;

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

export function createExampleGateway(options: ExampleGatewayOptions = {}) {
  const { authStore, siteStore, ...gatewayOptions } = options;
  const overrides = {
    ...(authStore ? { authStore } : {}),
    ...(siteStore ? { siteStore } : {})
  };

  let cachedKey: string | undefined;
  let cachedStack: Promise<RuntimeStack> | undefined;

  return createNetlifyGateway({
    ...gatewayOptions,
    beforeHandle({ request, runtime }) {
      return redirectAuthRoot(request, runtime);
    },
    createContext(services): Promise<RuntimeContext> {
      const key = runtimeCacheKey(services);
      if (cachedKey !== key) {
        cachedKey = key;
        cachedStack = createRuntimeStack(services, overrides).catch((error) => {
          // Do not pin a rejected stack to this isolate: a transient platform
          // failure should be retried by the next request.
          cachedKey = undefined;
          cachedStack = undefined;
          throw error;
        });
      }
      return cachedStack!.then((stack) => createRuntimeContext(stack, services));
    }
  });
}
