/**
 * Assemble the Veilgate stack for a Netlify Edge Function.
 *
 * One catch-all function serves both configured hosts. The auth host handles
 * `/_auth/*`; the main host handles the session bridge and protected
 * resources. Both hosts share the same deployment configuration.
 */

import { getStore } from '@netlify/blobs';
import {
  createAuthBridgeFromEnv,
  createAuthRuntimeFromEnv,
  type AuthBridgeRuntime,
  type AuthRuntime
} from '@veilgate/auth';
import {
  MemoryObjectStore,
  ResourceRouter,
  makeResourceReader,
  parseVerifyKeys,
  resolveDeploymentConfig,
  type DeploymentConfig,
  type ObjectReader,
  type ObjectStore,
  type RuntimeContext,
  type SessionVerifyKeyInput
} from '@veilgate/core';
import { VeilgateCertificateLoginMethod } from '@veilgate/login-cert';
import { FlatFilesModule } from '@veilgate/resources-flat';
import type { PlatformServices } from '@veilgate/platform-netlify';
import { createNetlifyBlobsObjectStore } from './netlify-blobs.js';
import { PROTECTED_SITE } from './site.js';

export const DEFAULT_AUTH_STATE_STORE = 'veilgate-auth';

export interface RuntimeOverrides {
  authStore?: ObjectStore;
  siteStore?: ObjectStore;
}

/** Values that affect the constructed stack. Used to reuse it within an isolate. */
export const RUNTIME_ENV_KEYS = [
  'PUBLIC_HOST',
  'AUTH_HOST',
  'AUTH_MODE',
  'SESSION_HANDOFF',
  'PUBLIC_ORIGIN',
  'AUTH_ORIGIN',
  'SESSION_COOKIE_NAME',
  'SESSION_MAX_AGE',
  'SESSION_NOW_TOLERANCE',
  'RESOURCES_MAY_EXECUTE_SCRIPTS',
  'BLOCKED_HOST_SUFFIXES',
  'BUILD_VERSION',
  'SESSION_SIGNING_KEY',
  'SESSION_VERIFY_KEYS',
  'AUTH_BRIDGE_CREDENTIAL',
  'VEILGATE_CA_PUBLIC_KEY',
  'VEILGATE_EXPECTED_ISSUER',
  'AUTH_STATE_STORE'
] as const;

export interface RuntimeStack {
  config: DeploymentConfig;
  auth: AuthRuntime;
  authBridge?: AuthBridgeRuntime;
  sessionVerifyKeys: readonly SessionVerifyKeyInput[];
  resourceReader: ObjectReader;
  resourceRouter: ResourceRouter;
}

export function runtimeCacheKey(services: PlatformServices): string {
  const entries: unknown[] = [services.previewHostSuffixes];
  for (const name of RUNTIME_ENV_KEYS) {
    entries.push(services.readEnv(name));
  }
  return JSON.stringify(entries);
}

function defaultAuthStore(services: PlatformServices): ObjectStore {
  const name =
    services.readEnv('AUTH_STATE_STORE')?.trim() || DEFAULT_AUTH_STATE_STORE;
  return createNetlifyBlobsObjectStore(
    getStore({ name, consistency: 'strong' })
  );
}

function defaultSiteStore(): ObjectStore {
  return new MemoryObjectStore({
    initial: Object.fromEntries(
      Object.entries(PROTECTED_SITE).map(([key, value]) => [
        key,
        { body: value.body, contentType: value.contentType }
      ])
    )
  });
}

/**
 * Build the parts that can be shared across requests in one isolate. Request
 * specific services (time, logging, waitUntil, fetch) stay in the context.
 */
export async function createRuntimeStack(
  services: PlatformServices,
  overrides: RuntimeOverrides = {}
): Promise<RuntimeStack> {
  const env = services.env;
  const caPublicKey = env.VEILGATE_CA_PUBLIC_KEY?.trim();
  if (!caPublicKey) {
    throw new Error('VEILGATE_CA_PUBLIC_KEY is required');
  }

  const login = new VeilgateCertificateLoginMethod({
    caPublicKey,
    ...(env.VEILGATE_EXPECTED_ISSUER?.trim()
      ? { expectedIssuer: env.VEILGATE_EXPECTED_ISSUER.trim() }
      : {})
  });
  const config = resolveDeploymentConfig(env, {
    blockedHostSuffixes: services.previewHostSuffixes,
    credentialCustody: login.credentialCustody
  });

  const authStore = overrides.authStore ?? defaultAuthStore(services);
  const siteStore = overrides.siteStore ?? defaultSiteStore();
  const auth = createAuthRuntimeFromEnv({
    env,
    config,
    login,
    authReader: authStore,
    authWriter: authStore
  });

  const authBridge =
    config.topology.mode === 'auth-origin' &&
    config.topology.sessionHandoff === 'main-callback'
      ? createAuthBridgeFromEnv({ env, config })
      : undefined;

  return {
    config,
    auth,
    ...(authBridge ? { authBridge } : {}),
    sessionVerifyKeys: parseVerifyKeys(env.SESSION_VERIFY_KEYS),
    resourceReader: makeResourceReader(siteStore),
    resourceRouter: new ResourceRouter([
      new FlatFilesModule({
        mount: '/',
        keyPrefix: 'site/',
        indexFile: 'index.html'
      })
    ])
  };
}

/** Add the per-request platform services to a cached stack. */
export function createRuntimeContext(
  stack: RuntimeStack,
  services: PlatformServices
): RuntimeContext {
  return {
    config: stack.config,
    env: services.env,
    secret: (name) => services.readEnv(name),
    fetch: services.fetch,
    now: services.now,
    cache: services.cache,
    ...(services.waitUntil ? { waitUntil: services.waitUntil } : {}),
    log: services.log,
    sessionVerifyKeys: stack.sessionVerifyKeys,
    resourceReader: stack.resourceReader,
    resourceRouter: stack.resourceRouter,
    auth: stack.auth,
    ...(stack.authBridge ? { authBridge: stack.authBridge } : {})
  };
}
