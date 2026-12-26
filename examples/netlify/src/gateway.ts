/**
 * Netlify Edge Function gateway: transport checks, auth panel, session
 * bridge and Aliyun OSS protected resources all go through core `handle()`.
 *
 * The static part of the stack is reused per isolate and keyed by deployment
 * env; request-scoped services are supplied per call.
 */

import {
  type CacheLike,
  type ObjectStore,
  type RuntimeContext
} from '@veilgate/core';
import {
  createNetlifyGateway,
  type NetlifyEdgeHandler
} from '@veilgate/platform-netlify';
import {
  createRuntimeContextResolver,
  redirectAuthRoot
} from './runtime.js';

export { redirectAuthRoot };

export interface ExampleGatewayOptions {
  /** Override the OSS auth-state store (tests or a custom backend). */
  authStore?: ObjectStore;
  /** Override the OSS resource store (tests or a custom backend). */
  siteStore?: ObjectStore;
  /** Test/local override of the string env map. When set, platform globals are not consulted. */
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  now?: () => number;
  cache?: CacheLike | null;
  log?: RuntimeContext['log'];
}

export function createExampleGateway(options: ExampleGatewayOptions = {}): NetlifyEdgeHandler {
  const { authStore, siteStore, ...platformOptions } = options;
  const overrides = {
    ...(authStore ? { authStore } : {}),
    ...(siteStore ? { siteStore } : {})
  };
  const resolveContext = createRuntimeContextResolver(overrides);

  return createNetlifyGateway({
    ...platformOptions,
    beforeHandle({ request, runtime }) {
      return redirectAuthRoot(request, runtime.config);
    },
    createContext(services): Promise<RuntimeContext> {
      return resolveContext(services);
    }
  });
}
