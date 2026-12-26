/**
 * Config-only Veilgate runtime for Cloudflare Pages Functions.
 *
 * Topology, cert trust, session keys and OSS credentials all come from Pages
 * environment variables. The auth project receives SESSION_SIGNING_KEY and
 * VEILGATE_CA_PUBLIC_KEY; the main project receives SESSION_VERIFY_KEYS.
 * No source change is needed to add, remove or replace protected files.
 */

import {
  DeploymentConfigError,
  MemoryObjectStore,
  ResourceRouter,
  assertResourcePrefix,
  cacheControlForPolicy,
  etagModeForResolution,
  makeResourceReader,
  parseVerifyKeys,
  resolveDeploymentConfig,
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
import type { PlatformServices } from '@veilgate/platform-cloudflare';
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

export function runtimeCacheKey(services: PlatformServices): string {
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
  services: PlatformServices,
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
    // The auth origin has no protected resource store; core rejects gate
    // requests on the auth host before any resource read occurs.
    resourceReader: stack.resourceReader ?? makeResourceReader(new MemoryObjectStore()),
    resourceRouter: stack.resourceRouter ?? new ResourceRouter([]),
    ...(stack.auth ? { auth: stack.auth } : {}),
    ...(stack.authBridge ? { authBridge: stack.authBridge } : {})
  };
}
