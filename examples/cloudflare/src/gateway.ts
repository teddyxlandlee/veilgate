/**
 * Cloudflare Pages Function gateway: transport checks, auth panel, session
 * bridge and Aliyun OSS protected resources all go through core `handle()`.
 *
 * The static part of the stack is reused per isolate and keyed by deployment
 * env; request-scoped services are supplied per call.
 */

import {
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
  createRuntimeContextResolver,
  redirectAuthRoot
} from './runtime.js';

export { redirectAuthRoot };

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
  const resolveContext = createRuntimeContextResolver(overrides);

  const pages = createCloudflarePagesFunction({
    ...platformOptions,
    createContext(services): Promise<RuntimeContext> {
      return resolveContext(services);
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
