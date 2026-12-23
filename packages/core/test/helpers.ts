import {
  buildSessionCookie,
  exportPkcs8PrivateKey,
  exportSpkiPublicKey,
  generateEd25519KeyPair,
  issueSession,
  makeResourceReader,
  ResourceRouter,
  sessionCookieAttributes,
  validateDeploymentConfig,
  type DeploymentConfig,
  type ObjectStore,
  type ResourceModule,
  type RuntimeContext,
  type SessionVerifyKeyInput
} from '@veilgate/core';

export const NOW = 1_800_000_000;
export const MAIN_HOST = 'main.example';
export const AUTH_HOST = 'auth.main.example';

export interface TestKeyMaterial {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  privatePem: string;
  publicSpki: Uint8Array;
}

function toPem(label: string, bytes: Uint8Array): string {
  const body = Buffer.from(bytes).toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}

export async function makeKeys(): Promise<TestKeyMaterial> {
  const pair = await generateEd25519KeyPair();
  const spki = await exportSpkiPublicKey(pair.publicKey);
  const pkcs8 = await exportPkcs8PrivateKey(pair.privateKey);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privatePem: toPem('PRIVATE KEY', pkcs8),
    publicSpki: spki
  };
}

export function makeConfig(
  mode: 'same-origin' | 'auth-origin' = 'auth-origin',
  handoff: 'main-callback' | 'domain-cookie' = 'main-callback',
  overrides: Partial<DeploymentConfig> = {}
): DeploymentConfig {
  const hostOnly = mode === 'same-origin' || handoff === 'main-callback';
  const config: DeploymentConfig = {
    topology:
      mode === 'same-origin'
        ? { mode, mainHost: MAIN_HOST, authHost: MAIN_HOST }
        : { mode, mainHost: MAIN_HOST, authHost: AUTH_HOST, sessionHandoff: handoff },
    requireHttps: true,
    blockedHostSuffixes: ['.netlify.app', '.pages.dev'],
    sessionCookieName: hostOnly ? '__Host-veilgate_session' : '__Secure-veilgate_session',
    sessionMaxAgeSeconds: 86400,
    nowToleranceSeconds: 30,
    resourcesMayExecuteScripts: true,
    ...overrides
  };
  validateDeploymentConfig(config);
  return config;
}

export async function issueTestToken(
  keys: TestKeyMaterial,
  config: DeploymentConfig,
  input: {
    sub?: string;
    jti?: string;
    now?: number;
    maxAgeSeconds?: number;
    iss?: string;
    aud?: string;
    kid?: string;
  } = {}
): Promise<string> {
  const iss =
    input.iss ??
    (config.topology.mode === 'same-origin'
      ? `https://${config.topology.mainHost}`
      : `https://${config.topology.authHost}`);
  const aud = input.aud ?? `https://${config.topology.mainHost}`;
  return issueSession(keys.privateKey, {
    sub: input.sub ?? 'alice',
    jti: input.jti ?? '0123456789abcdef',
    now: input.now ?? NOW,
    maxAgeSeconds: input.maxAgeSeconds ?? config.sessionMaxAgeSeconds,
    iss,
    aud,
    ...(input.kid !== undefined ? { kid: input.kid } : {})
  });
}

export async function makeCookie(
  keys: TestKeyMaterial,
  config: DeploymentConfig,
  input: Parameters<typeof issueTestToken>[2] = {}
): Promise<string> {
  const token = await issueTestToken(keys, config, input);
  return buildSessionCookie(token, sessionCookieAttributes(config));
}

export interface MakeContextOptions {
  config: DeploymentConfig;
  store: ObjectStore;
  verifyKeys?: readonly SessionVerifyKeyInput[];
  modules?: readonly ResourceModule[];
  now?: number;
  auth?: RuntimeContext['auth'];
  authBridge?: RuntimeContext['authBridge'];
  logs?: Array<{ event: string; fields?: Record<string, string | number | boolean | undefined> }>;
  fetch?: typeof fetch;
}

export function makeContext(options: MakeContextOptions): RuntimeContext {
  return {
    config: options.config,
    env: {},
    secret: () => undefined,
    fetch: options.fetch ?? (async () => {
      throw new Error('unexpected fetch');
    }),
    now: () => options.now ?? NOW,
    cache: null,
    log: (event, fields) => {
      options.logs?.push({ event, ...(fields ? { fields } : {}) });
    },
    sessionVerifyKeys: options.verifyKeys ?? [],
    resourceReader: makeResourceReader(options.store),
    resourceRouter: new ResourceRouter(options.modules ?? []),
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.authBridge ? { authBridge: options.authBridge } : {})
  };
}

export function collectBody(response: Response): Promise<string> {
  return response.text();
}
