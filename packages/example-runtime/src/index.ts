/**
 * Shared, env-driven assembly for the Veilgate production examples.
 *
 * This package composes @veilgate/core, @veilgate/auth, @veilgate/login-cert,
 * @veilgate/resources-flat, and @veilgate/storage-aliyun-oss into a
 * RuntimeContext. It is example support code, not part of the core API.
 */

import {
  DeploymentConfigError,
  MemoryObjectStore,
  ResourceRouter,
  assertResourcePrefix,
  cacheControlForPolicy,
  checkTransport,
  roleOfHost,
  makeResourceReader,
  parseVerifyKeys,
  resolveDeploymentConfig,
  type CacheLike,
  type DeploymentConfig,
  type ObjectReader,
  type ObjectStore,
  type ResourceCachePolicy,
  type ResourceEtagMode,
  type RuntimeContext,
  type SessionVerifyKeyInput
} from '@veilgate/core';
import {
  createAuthBridgeFromEnv,
  createAuthRuntimeFromEnv,
  type AuthBridgeRuntime,
  type AuthRuntime
} from '@veilgate/auth';
import { VeilgateCertificateLoginMethod } from '@veilgate/login-cert';
import { FlatFilesModule } from '@veilgate/resources-flat';
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';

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
  'OSS_REGION',
  'OSS_BUCKET',
  'OSS_ACCESS_KEY_ID',
  'OSS_ACCESS_KEY_SECRET',
  'OSS_SECURITY_TOKEN',
  'OSS_ENDPOINT',
  'SITE_KEY_PREFIX',
  'SITE_CACHE_POLICY',
  'SITE_ETAG'
] as const;

/**
 * Structural subset of the platform adapters' PlatformServices. The examples
 * pass their platform adapter's services directly; this package therefore
 * avoids depending on either platform package.
 */
export interface ExamplePlatformServices {
  bindings: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string | undefined>>;
  readEnv(name: string): string | undefined;
  previewHostSuffixes: readonly string[];
  fetch: typeof fetch;
  /** Seconds. */
  now: () => number;
  cache: CacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  log: RuntimeContext['log'];
}

export interface RuntimeOverrides {
  authStore?: ObjectStore;
  siteStore?: ObjectStore;
}

export interface RuntimeStack {
  config: RuntimeContext['config'];
  auth?: AuthRuntime;
  authBridge?: AuthBridgeRuntime;
  sessionVerifyKeys: readonly SessionVerifyKeyInput[];
  resourceReader?: ObjectReader;
  resourceRouter?: ResourceRouter;
}

export function runtimeCacheKey(services: ExamplePlatformServices): string {
  const entries: unknown[] = [services.previewHostSuffixes];
  for (const name of RUNTIME_ENV_KEYS) entries.push(services.readEnv(name));
  return JSON.stringify(entries);
}

function requiredEnv(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new DeploymentConfigError(`${name} is required`);
  return value;
}

function createOssStoreFromEnv(
  env: Readonly<Record<string, string | undefined>>
): ObjectStore {
  const missing = [
    'OSS_REGION',
    'OSS_BUCKET',
    'OSS_ACCESS_KEY_ID',
    'OSS_ACCESS_KEY_SECRET'
  ].filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new DeploymentConfigError(`missing OSS configuration: ${missing.join(', ')}`);
  }
  return createAliyunOssObjectStore({
    region: requiredEnv(env, 'OSS_REGION'),
    bucket: requiredEnv(env, 'OSS_BUCKET'),
    credentials: {
      accessKeyId: requiredEnv(env, 'OSS_ACCESS_KEY_ID'),
      accessKeySecret: requiredEnv(env, 'OSS_ACCESS_KEY_SECRET'),
      ...(env.OSS_SECURITY_TOKEN?.trim()
        ? { securityToken: env.OSS_SECURITY_TOKEN.trim() }
        : {})
    },
    ...(env.OSS_ENDPOINT?.trim() ? { endpoint: env.OSS_ENDPOINT.trim() } : {})
  });
}

function parseCachePolicy(raw: string | undefined): ResourceCachePolicy | undefined {
  if (!raw?.trim()) return undefined;
  const text = raw.trim();
  let value: ResourceCachePolicy;
  if (text.startsWith('{')) {
    try {
      value = JSON.parse(text) as ResourceCachePolicy;
    } catch {
      throw new DeploymentConfigError('SITE_CACHE_POLICY JSON is malformed');
    }
  } else if (text === 'revalidate' || text === 'immutable') {
    value = text;
  } else {
    throw new DeploymentConfigError(
      'SITE_CACHE_POLICY must be "revalidate", "immutable", or a JSON policy object'
    );
  }
  try {
    cacheControlForPolicy(value);
  } catch {
    throw new DeploymentConfigError('SITE_CACHE_POLICY is invalid');
  }
  return value;
}

function parseEtagMode(raw: string | undefined): ResourceEtagMode | undefined {
  if (!raw?.trim()) return undefined;
  const text = raw.trim();
  if (text !== 'content' && text !== 'stored' && text !== 'none') {
    throw new DeploymentConfigError('SITE_ETAG must be "content", "stored", or "none"');
  }
  return text;
}

export async function createRuntimeStack(
  services: ExamplePlatformServices,
  overrides: RuntimeOverrides = {}
): Promise<RuntimeStack> {
  const env = services.env;
  const hasAuthSigning = Boolean(env.SESSION_SIGNING_KEY?.trim());
  const hasMainVerify = Boolean(env.SESSION_VERIFY_KEYS?.trim());
  if (!hasAuthSigning && !hasMainVerify) {
    throw new DeploymentConfigError(
      'neither SESSION_SIGNING_KEY nor SESSION_VERIFY_KEYS is set; import auth.env or main.env'
    );
  }

  const login = hasAuthSigning
    ? new VeilgateCertificateLoginMethod({
        caPublicKey: requiredEnv(env, 'VEILGATE_CA_PUBLIC_KEY'),
        ...(env.VEILGATE_EXPECTED_ISSUER?.trim()
          ? { expectedIssuer: env.VEILGATE_EXPECTED_ISSUER.trim() }
          : {})
      })
    : undefined;
  const config = resolveDeploymentConfig(env, {
    blockedHostSuffixes: services.previewHostSuffixes,
    ...(login ? { credentialCustody: login.credentialCustody } : {})
  });

  const stack: RuntimeStack = {
    config,
    sessionVerifyKeys: parseVerifyKeys(env.SESSION_VERIFY_KEYS)
  };

  if (login) {
    const authStore = overrides.authStore ?? createOssStoreFromEnv(env);
    stack.auth = createAuthRuntimeFromEnv({
      env,
      config,
      login,
      authReader: authStore,
      authWriter: authStore
    });
  }

  if (hasMainVerify) {
    const siteStore = overrides.siteStore ?? createOssStoreFromEnv(env);
    const keyPrefix = env.SITE_KEY_PREFIX?.trim() || 'site/';
    try {
      assertResourcePrefix(keyPrefix);
    } catch {
      throw new DeploymentConfigError('SITE_KEY_PREFIX is outside the resource namespace');
    }
    const cachePolicy = parseCachePolicy(env.SITE_CACHE_POLICY);
    const etag = parseEtagMode(env.SITE_ETAG);
    stack.authBridge = createAuthBridgeFromEnv({ env, config });
    stack.resourceReader = makeResourceReader(siteStore);
    stack.resourceRouter = new ResourceRouter([
      new FlatFilesModule({
        mount: '/',
        keyPrefix,
        indexFile: 'index.html',
        ...(cachePolicy ? { cachePolicy } : {}),
        ...(etag ? { etag } : {})
      })
    ]);
  }

  return stack;
}

export function createRuntimeContext(
  stack: RuntimeStack,
  services: ExamplePlatformServices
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
    // The auth origin has no protected resource store; core rejects gate
    // requests on the auth host before any resource read occurs.
    resourceReader: stack.resourceReader ?? makeResourceReader(new MemoryObjectStore()),
    resourceRouter: stack.resourceRouter ?? new ResourceRouter([]),
    ...(stack.auth ? { auth: stack.auth } : {}),
    ...(stack.authBridge ? { authBridge: stack.authBridge } : {})
  };
}

/**
 * Build a per-isolate resolver that caches the static runtime stack keyed by
 * the deployment env while rebuilding request-scoped services for each call.
 * Store overrides disable caching so one resolver never shares injected stores.
 */
export function createRuntimeContextResolver(
  overrides: RuntimeOverrides = {}
): (services: ExamplePlatformServices) => Promise<RuntimeContext> {
  const cacheable = !overrides.authStore && !overrides.siteStore;
  let cachedKey: string | undefined;
  let cachedStack: Promise<RuntimeStack> | undefined;

  return (services) => {
    if (!cacheable) {
      return createRuntimeStack(services, overrides).then((stack) =>
        createRuntimeContext(stack, services)
      );
    }
    const key = runtimeCacheKey(services);
    if (cachedKey !== key) {
      cachedKey = key;
      cachedStack = createRuntimeStack(services).catch((error) => {
        // Do not pin a rejected stack to this isolate: a transient platform
        // failure should be retried by the next request.
        cachedKey = undefined;
        cachedStack = undefined;
        throw error;
      });
    }
    return cachedStack!.then((stack) => createRuntimeContext(stack, services));
  };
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
