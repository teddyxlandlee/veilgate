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
import type { ObjectStore, RuntimeContext } from '@veilgate/core';
import {
  createRuntimeContext,
  createRuntimeStack,
  runtimeCacheKey,
  type RuntimeStack
} from './runtime.js';

export interface ExampleGatewayOptions
  extends Omit<NetlifyGatewayOptions, 'createContext'> {
  /** Override the durable auth state store (tests or a custom backend). */
  authStore?: ObjectStore;
  /** Override the protected resource store. */
  siteStore?: ObjectStore;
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
