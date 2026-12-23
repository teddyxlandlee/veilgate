/**
 * Short-lived, asymmetrically signed session JWTs and their cookies.
 *
 * The auth origin signs with the private key; the gate and the main-origin
 * bridge only ever hold verification public keys. Tokens carry `iss` (auth
 * origin) and `aud` (main origin), which are both checked exactly.
 */

import { fromBase64Url, utf8Encode } from './bytes.js';
import {
  DEFAULT_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_MAX_AGE_SECONDS,
  authOrigin,
  mainOrigin,
  type DeploymentConfig
} from './config.js';
import { decodeJws, encodeJws, verifyJws } from './jws.js';
import {
  importSigningKey,
  type KeyMaterial
} from './webcrypto.js';

export const SESSION_COOKIE_NAME = DEFAULT_SESSION_COOKIE_NAME;
export const SESSION_COOKIE_MAX_AGE = DEFAULT_SESSION_MAX_AGE_SECONDS;

export interface SessionClaims {
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  iss?: string;
  aud?: string;
}

export interface SessionVerifyKey {
  kid?: string;
  key: KeyMaterial;
}

export type SessionVerifyKeyInput = KeyMaterial | SessionVerifyKey;

export interface IssueSessionInput {
  sub: string;
  jti: string;
  now?: number;
  maxAgeSeconds?: number;
  iss?: string;
  aud?: string;
  kid?: string;
}

export interface SessionExpectations {
  iss?: string;
  aud?: string;
}

function isCryptoKeyLike(value: unknown): value is CryptoKey {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CryptoKey).type === 'string' &&
    typeof (value as CryptoKey).algorithm === 'object'
  );
}

function isVerifyKeyObject(value: unknown): value is SessionVerifyKey {
  return (
    typeof value === 'object' &&
    value !== null &&
    'key' in value &&
    !isCryptoKeyLike(value)
  );
}

function normaliseVerifyKey(input: SessionVerifyKeyInput): SessionVerifyKey {
  return isVerifyKeyObject(input) ? input : { key: input };
}

export async function issueSession(
  signingKey: KeyMaterial,
  input: IssueSessionInput
): Promise<string> {
  if (typeof input.sub !== 'string' || input.sub.length === 0) {
    throw new Error('session sub must be a non-empty string');
  }
  if (typeof input.jti !== 'string' || input.jti.length === 0) {
    throw new Error('session jti must be a non-empty string');
  }
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const maxAge = input.maxAgeSeconds ?? SESSION_COOKIE_MAX_AGE;
  if (!Number.isFinite(now) || !Number.isInteger(now)) throw new Error('session now must be integer seconds');
  if (!Number.isInteger(maxAge) || maxAge <= 0) throw new Error('session maxAge must be a positive integer');

  const payload: SessionClaims = {
    sub: input.sub,
    jti: input.jti,
    iat: now,
    exp: now + maxAge,
    ...(input.iss !== undefined ? { iss: input.iss } : {}),
    ...(input.aud !== undefined ? { aud: input.aud } : {})
  };
  const key = await importSigningKey(signingKey);
  return encodeJws(
    {
      alg: 'EdDSA',
      typ: 'JWT',
      ...(input.kid !== undefined ? { kid: input.kid } : {})
    },
    payload,
    key
  );
}

export async function issueSessionForConfig(
  signingKey: KeyMaterial,
  config: DeploymentConfig,
  input: Omit<IssueSessionInput, 'iss' | 'aud' | 'maxAgeSeconds'> & {
    maxAgeSeconds?: number;
  }
): Promise<string> {
  return issueSession(signingKey, {
    ...input,
    maxAgeSeconds: input.maxAgeSeconds ?? config.sessionMaxAgeSeconds,
    iss: authOrigin(config),
    aud: mainOrigin(config)
  });
}

function payloadLooksSane(payload: unknown): payload is SessionClaims {
  if (typeof payload !== 'object' || payload === null) return false;
  const value = payload as Partial<SessionClaims>;
  if (typeof value.sub !== 'string' || value.sub.length === 0 || value.sub.length > 512) return false;
  if (typeof value.jti !== 'string' || value.jti.length === 0 || value.jti.length > 512) return false;
  if (!Number.isInteger(value.iat) || !Number.isInteger(value.exp)) return false;
  if (value.iss !== undefined && typeof value.iss !== 'string') return false;
  if (value.aud !== undefined && typeof value.aud !== 'string') return false;
  return true;
}

async function verifyToken(
  token: string,
  verifyKeys: readonly SessionVerifyKeyInput[],
  now: number,
  expected: SessionExpectations
): Promise<SessionClaims | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 16_384) return null;
  if (verifyKeys.length === 0) return null;

  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  try {
    header = decodeJws(token).header;
  } catch {
    return null;
  }
  if (header.alg !== 'EdDSA' || header.typ !== 'JWT') return null;
  const keyId = typeof header.kid === 'string' ? header.kid : undefined;
  if (header.kid !== undefined && keyId === undefined) return null;

  const candidates = verifyKeys.map(normaliseVerifyKey).filter((entry) => {
    if (keyId === undefined) return true;
    return entry.kid === keyId;
  });
  if (candidates.length === 0) return null;

  let claims: SessionClaims | null = null;
  for (const candidate of candidates) {
    try {
      const parts = await verifyJws<{ alg: string; typ?: string; kid?: string }, unknown>(
        token,
        candidate.key,
        { alg: 'EdDSA', typ: 'JWT' }
      );
      if (payloadLooksSane(parts.payload)) {
        claims = parts.payload;
        break;
      }
    } catch {
      // Try the next key (rotation).
    }
  }
  if (!claims) return null;
  if (claims.exp < now) return null;
  if (claims.iat > now + 60) return null;
  if (claims.exp <= claims.iat) return null;
  if (expected.iss !== undefined && claims.iss !== expected.iss) return null;
  if (expected.aud !== undefined && claims.aud !== expected.aud) return null;
  return claims;
}

/** Parse a `Cookie:` header. Duplicate names: last wins, matching browsers. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!header) return out;
  for (const chunk of header.split(';')) {
    const separator = chunk.indexOf('=');
    if (separator <= 0) continue;
    const name = chunk.slice(0, separator).trim();
    const value = chunk.slice(separator + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

export function readSessionCookie(
  header: string | null | undefined,
  name: string = SESSION_COOKIE_NAME
): string | null {
  return parseCookieHeader(header)[name] ?? null;
}

/**
 * Read and verify a session from a Cookie header. Returns `null` for every
 * failure; the gate must collapse all of them into the unified 404.
 */
export async function verifySession(
  cookieHeader: string | null,
  verifyKeys: readonly SessionVerifyKeyInput[],
  now: number,
  expected: SessionExpectations = {},
  cookieName: string = SESSION_COOKIE_NAME
): Promise<SessionClaims | null> {
  const token = readSessionCookie(cookieHeader, cookieName);
  if (!token) return null;
  return verifyToken(token, verifyKeys, now, expected);
}

/** Verify a raw JWT, for the main-origin bridge and auth exchange paths. */
export async function verifySessionToken(
  token: string | null | undefined,
  verifyKeys: readonly SessionVerifyKeyInput[],
  now: number,
  expected: SessionExpectations = {}
): Promise<SessionClaims | null> {
  if (!token) return null;
  return verifyToken(token, verifyKeys, now, expected);
}

export interface CookieAttributes {
  name?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Lax' | 'Strict' | 'None';
  maxAge?: number;
  expires?: Date;
}

function validCookieName(name: string): boolean {
  return /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name) && name.length <= 256;
}

function validCookieDomain(domain: string): boolean {
  return /^[a-z0-9.-]+$/.test(domain) && !domain.includes('..');
}

export function buildSessionCookie(token: string, attributes: CookieAttributes = {}): string {
  const {
    name = SESSION_COOKIE_NAME,
    path = '/',
    secure = true,
    httpOnly = true,
    sameSite = 'Lax',
    maxAge = SESSION_COOKIE_MAX_AGE
  } = attributes;
  if (!validCookieName(name)) throw new Error('invalid cookie name');
  if ((!token && maxAge !== 0) || /[;\s"]/.test(token)) throw new Error('invalid cookie value');
  if (!path.startsWith('/') || /[;\s]/.test(path)) throw new Error('invalid cookie path');
  if (attributes.domain !== undefined) {
    if (!validCookieDomain(attributes.domain)) throw new Error('invalid cookie domain');
  }
  if (maxAge !== undefined && (!Number.isFinite(maxAge) || maxAge < 0)) {
    throw new Error('invalid cookie maxAge');
  }
  const parts = [`${name}=${token}`, `Path=${path}`];
  if (attributes.domain !== undefined) parts.push(`Domain=${attributes.domain}`);
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  if (attributes.expires instanceof Date) {
    if (Number.isNaN(attributes.expires.getTime())) throw new Error('invalid cookie expires');
    parts.push(`Expires=${attributes.expires.toUTCString()}`);
  }
  if (secure) parts.push('Secure');
  if (httpOnly) parts.push('HttpOnly');
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  return parts.join('; ');
}

export function buildClearSessionCookie(attributes: CookieAttributes = {}): string {
  return buildSessionCookie('', {
    ...attributes,
    maxAge: 0,
    expires: new Date(0)
  });
}

/**
 * Session cookie attributes for the configured handoff.
 * - same-origin: host-only (no Domain), __Host-
 * - auth-origin + main-callback: set by the main bridge, host-only, __Host-
 * - auth-origin + domain-cookie: Domain=mainHost, __Secure-
 */
export function sessionCookieAttributes(
  config: DeploymentConfig,
  overrides: Partial<CookieAttributes> = {}
): CookieAttributes {
  const domainCookie =
    config.topology.mode === 'auth-origin' && config.topology.sessionHandoff === 'domain-cookie';
  return {
    name: config.sessionCookieName,
    secure: config.requireHttps,
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: config.sessionMaxAgeSeconds,
    ...(domainCookie ? { domain: config.topology.mainHost } : {}),
    ...overrides
  };
}

export async function readJwsHeaderWithoutVerification(token: string): Promise<{
  alg?: unknown;
  typ?: unknown;
  kid?: unknown;
} | null> {
  try {
    return decodeJws(token).header;
  } catch {
    return null;
  }
}

export function signingInputForTest(token: string): Uint8Array | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    // Decoding only verifies syntax; this helper exists for tests that need the
    // signed bytes without re-exporting JWS internals.
    fromBase64Url(parts[2] as string);
    return utf8Encode(`${parts[0] as string}.${parts[1] as string}`);
  } catch {
    return null;
  }
}
