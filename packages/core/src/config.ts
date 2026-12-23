/**
 * Deployment configuration and its startup validation.
 *
 * Configuration is a deploy-time constant. It is never inferred from a request
 * host: the unified 404 body, session audience, cookie domain and routing role
 * all depend on these values being stable for the lifetime of an instance.
 */

export type CredentialCustody =
  | 'origin-local-reusable-secret'
  | 'external-authenticator'
  | 'server-session';

export type AuthTopology =
  | { mode: 'same-origin'; mainHost: string; authHost: string }
  | {
      mode: 'auth-origin';
      mainHost: string;
      authHost: string;
      sessionHandoff: 'main-callback' | 'domain-cookie';
    };

export interface DeploymentConfig {
  topology: AuthTopology;
  requireHttps: boolean;
  blockedHostSuffixes: readonly string[];
  sessionCookieName: string;
  sessionMaxAgeSeconds: number;
  nowToleranceSeconds: number;
  resourcesMayExecuteScripts: boolean;
  buildVersion?: string;
}

export class DeploymentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeploymentConfigError';
  }
}

export interface ConfigValidationOptions {
  credentialCustody?: CredentialCustody;
}

export const DEFAULT_SESSION_COOKIE_NAME = '__Host-veilgate_session';
export const DEFAULT_SECURE_SESSION_COOKIE_NAME = '__Secure-veilgate_session';
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 86400;
export const DEFAULT_NOW_TOLERANCE_SECONDS = 30;

export function stripPort(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const colon = value.indexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Normalise a configured hostname. A scheme, path, port, whitespace, or a bare
 * trailing dot is rejected rather than silently repaired: a typo in a security
 * boundary must fail startup, not degrade to a subtly different origin.
 */
export function normalizeHost(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || value.length > 253) return undefined;
  if (value.includes('://') || value.includes('/') || value.includes(':') || value.includes('@')) {
    return undefined;
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(value)) {
    return undefined;
  }
  return value;
}

export function isStrictSubdomain(child: string, parent: string): boolean {
  return child !== parent && child.endsWith(`.${parent}`);
}

export function allowedHosts(config: Pick<DeploymentConfig, 'topology'>): readonly string[] {
  const { topology } = config;
  return topology.mode === 'same-origin' ? [topology.mainHost] : [topology.mainHost, topology.authHost];
}

/** The origin whose login proof (timestamp|host) is bound to. */
export function loginOriginHost(config: Pick<DeploymentConfig, 'topology'>): string {
  return config.topology.authHost;
}

export function mainOriginHost(config: Pick<DeploymentConfig, 'topology'>): string {
  return config.topology.mainHost;
}

export function authOriginHost(config: Pick<DeploymentConfig, 'topology'>): string {
  return config.topology.authHost;
}

export function mainOrigin(config: Pick<DeploymentConfig, 'topology'>): string {
  return `https://${config.topology.mainHost}`;
}

export function authOrigin(config: Pick<DeploymentConfig, 'topology'>): string {
  return `https://${config.topology.authHost}`;
}

function normalizedSuffix(raw: string): string | undefined {
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  const bare = value.startsWith('.') ? value.slice(1) : value;
  const host = normalizeHost(bare);
  if (!host) return undefined;
  return `.${host}`;
}

function parseBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new DeploymentConfigError(`${name} must be true or false`);
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  if (!/^[0-9]+$/.test(value.trim())) throw new DeploymentConfigError(`${name} must be a positive integer`);
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new DeploymentConfigError(`${name} must be a positive integer`);
  }
  return parsed;
}

function envString(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function validateOptionalOrigin(
  value: string | undefined,
  expectedHost: string,
  name: string
): void {
  if (!value) return;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DeploymentConfigError(`${name} must be an absolute https origin`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== expectedHost ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new DeploymentConfigError(`${name} must be exactly https://${expectedHost}`);
  }
}

export interface ResolveConfigOptions {
  /** Platform-provided preview/deploy suffixes. */
  blockedHostSuffixes?: readonly string[];
  /** Login adapter's declared credential custody, used for topology safety. */
  credentialCustody?: CredentialCustody;
  /**
   * Only for an explicit local development harness. Production entries never
   * expose this as an environment switch.
   */
  requireHttps?: boolean;
}

/** Read and validate a deployment config from platform-neutral env strings. */
export function resolveDeploymentConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: ResolveConfigOptions = {}
): DeploymentConfig {
  const modeRaw = envString(env, 'AUTH_MODE') ?? 'auth-origin';
  if (modeRaw !== 'same-origin' && modeRaw !== 'auth-origin') {
    throw new DeploymentConfigError('AUTH_MODE must be "same-origin" or "auth-origin"');
  }

  const mainHost = normalizeHost(envString(env, 'PUBLIC_HOST'));
  if (!mainHost) throw new DeploymentConfigError('PUBLIC_HOST must be a valid hostname');

  const authHostRaw = envString(env, 'AUTH_HOST');
  let topology: AuthTopology;
  if (modeRaw === 'same-origin') {
    const authHost = authHostRaw ? normalizeHost(authHostRaw) : mainHost;
    if (!authHost) throw new DeploymentConfigError('AUTH_HOST must be a valid hostname');
    if (authHost !== mainHost) {
      throw new DeploymentConfigError('same-origin topology requires AUTH_HOST to equal PUBLIC_HOST');
    }
    topology = { mode: 'same-origin', mainHost, authHost };
  } else {
    if (!authHostRaw) {
      throw new DeploymentConfigError('AUTH_HOST is required for auth-origin topology');
    }
    const authHost = normalizeHost(authHostRaw);
    if (!authHost) throw new DeploymentConfigError('AUTH_HOST must be a valid hostname');
    if (authHost === mainHost) {
      throw new DeploymentConfigError(
        'auth-origin topology requires AUTH_HOST to differ from PUBLIC_HOST'
      );
    }
    const handoffRaw = envString(env, 'SESSION_HANDOFF') ?? 'main-callback';
    if (handoffRaw !== 'main-callback' && handoffRaw !== 'domain-cookie') {
      throw new DeploymentConfigError(
        'SESSION_HANDOFF must be "main-callback" or "domain-cookie"'
      );
    }
    topology = { mode: 'auth-origin', mainHost, authHost, sessionHandoff: handoffRaw };
  }

  validateOptionalOrigin(envString(env, 'PUBLIC_ORIGIN'), mainHost, 'PUBLIC_ORIGIN');
  validateOptionalOrigin(envString(env, 'AUTH_ORIGIN'), topology.authHost, 'AUTH_ORIGIN');

  const suffixSource: string[] = [];
  if (options.blockedHostSuffixes) suffixSource.push(...options.blockedHostSuffixes);
  const suffixEnv = envString(env, 'BLOCKED_HOST_SUFFIXES');
  if (suffixEnv) suffixSource.push(...suffixEnv.split(','));
  const blockedHostSuffixes: string[] = [];
  for (const raw of suffixSource) {
    if (!raw.trim()) continue;
    const normalized = normalizedSuffix(raw);
    if (!normalized) {
      throw new DeploymentConfigError(`invalid blocked host suffix ${JSON.stringify(raw)}`);
    }
    if (!blockedHostSuffixes.includes(normalized)) blockedHostSuffixes.push(normalized);
  }

  const hostOnlyCookie =
    topology.mode === 'same-origin' || topology.sessionHandoff === 'main-callback';
  const defaultCookieName =
    options.requireHttps === false
      ? 'veilgate_session'
      : hostOnlyCookie
        ? DEFAULT_SESSION_COOKIE_NAME
        : DEFAULT_SECURE_SESSION_COOKIE_NAME;
  const sessionCookieName = envString(env, 'SESSION_COOKIE_NAME') ?? defaultCookieName;
  const sessionMaxAgeSeconds = parsePositiveInteger(
    envString(env, 'SESSION_MAX_AGE'),
    DEFAULT_SESSION_MAX_AGE_SECONDS,
    'SESSION_MAX_AGE'
  );
  const nowToleranceSeconds = parsePositiveInteger(
    envString(env, 'SESSION_NOW_TOLERANCE'),
    DEFAULT_NOW_TOLERANCE_SECONDS,
    'SESSION_NOW_TOLERANCE'
  );

  // The current default is deliberately true: resources are not restricted by
  // Veilgate. A deployment that can enforce a no-script resource CSP may turn
  // this off, which is what makes safe same-origin reusable-secret login
  // possible.
  const resourcesMayExecuteScripts = parseBoolean(
    envString(env, 'RESOURCES_MAY_EXECUTE_SCRIPTS'),
    true,
    'RESOURCES_MAY_EXECUTE_SCRIPTS'
  );

  const config: DeploymentConfig = {
    topology,
    requireHttps: options.requireHttps ?? true,
    blockedHostSuffixes,
    sessionCookieName,
    sessionMaxAgeSeconds,
    nowToleranceSeconds,
    resourcesMayExecuteScripts,
    ...(envString(env, 'BUILD_VERSION')
      ? { buildVersion: envString(env, 'BUILD_VERSION') as string }
      : {})
  };
  validateDeploymentConfig(config, {
    ...(options.credentialCustody ? { credentialCustody: options.credentialCustody } : {})
  });
  return config;
}

/**
 * Startup validation. Any error here must stop the deployment before a request
 * is served; a partially valid configuration is a security bug waiting to
 * happen.
 */
export function validateDeploymentConfig(
  config: DeploymentConfig,
  options: ConfigValidationOptions = {}
): void {
  const { topology } = config;
  if (normalizeHost(topology.mainHost) !== topology.mainHost) {
    throw new DeploymentConfigError('topology.mainHost must be a normalised hostname');
  }
  if (normalizeHost(topology.authHost) !== topology.authHost) {
    throw new DeploymentConfigError('topology.authHost must be a normalised hostname');
  }

  if (topology.mode === 'same-origin') {
    if (topology.authHost !== topology.mainHost) {
      throw new DeploymentConfigError('same-origin topology requires authHost === mainHost');
    }
    if (
      config.resourcesMayExecuteScripts &&
      options.credentialCustody === 'origin-local-reusable-secret'
    ) {
      throw new DeploymentConfigError(
        'refusing same-origin topology with origin-local-reusable-secret credentials while resources may execute scripts; use auth-origin'
      );
    }
    if (config.sessionCookieName.startsWith('__Secure-')) {
      throw new DeploymentConfigError('same-origin session cookie must use the __Host- prefix');
    }
    if (config.requireHttps && !config.sessionCookieName.startsWith('__Host-')) {
      throw new DeploymentConfigError('host-only session cookies must use the __Host- prefix');
    }
  } else {
    if (topology.authHost === topology.mainHost) {
      throw new DeploymentConfigError('auth-origin topology requires authHost !== mainHost');
    }
    if (topology.sessionHandoff === 'domain-cookie') {
      if (!isStrictSubdomain(topology.authHost, topology.mainHost)) {
        throw new DeploymentConfigError(
          'domain-cookie handoff requires authHost to be a strict subdomain of mainHost'
        );
      }
      if (config.sessionCookieName.startsWith('__Host-')) {
        throw new DeploymentConfigError('domain-cookie session cookies cannot use the __Host- prefix');
      }
      if (config.requireHttps && !config.sessionCookieName.startsWith('__Secure-')) {
        throw new DeploymentConfigError('domain-cookie session cookies must use the __Secure- prefix');
      }
    } else {
      if (config.sessionCookieName.startsWith('__Secure-')) {
        throw new DeploymentConfigError('main-callback session cookie must use the __Host- prefix');
      }
      if (config.requireHttps && !config.sessionCookieName.startsWith('__Host-')) {
        throw new DeploymentConfigError('host-only session cookies must use the __Host- prefix');
      }
    }
  }

  if (!Number.isSafeInteger(config.sessionMaxAgeSeconds) || config.sessionMaxAgeSeconds <= 0) {
    throw new DeploymentConfigError('sessionMaxAgeSeconds must be a positive integer');
  }
  if (!Number.isSafeInteger(config.nowToleranceSeconds) || config.nowToleranceSeconds < 0) {
    throw new DeploymentConfigError('nowToleranceSeconds must be a non-negative integer');
  }
  for (const suffix of config.blockedHostSuffixes) {
    if (!normalizedSuffix(suffix)) {
      throw new DeploymentConfigError(`invalid blocked host suffix ${JSON.stringify(suffix)}`);
    }
  }
  for (const field of [config.sessionCookieName]) {
    if (
      !/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(field) ||
      field.length > 256
    ) {
      throw new DeploymentConfigError('sessionCookieName contains characters not valid in a cookie name');
    }
  }
}
