/** Veilgate certificate (JWS `typ: VEILGATE-CERT`) issuance and verification. */

import {
  fromBase64Url,
  toBase64Url,
  utf8Decode,
  verifyJws,
  encodeJws,
  JwsError,
  type KeyMaterial
} from '@veilgate/core';

export const VEILGATE_CERT_TYP = 'VEILGATE-CERT';
export const VEILGATE_CERT_ALG = 'EdDSA';
export const VEILGATE_CERT_ISSUER = 'veilgate-ca';
const JTI_BYTES = 8;

export interface VeilgateCertPayload {
  sub: string;
  pub: string;
  iat: number;
  exp: number;
  jti: string;
  iss: string;
  [key: string]: unknown;
}

export interface VeilgateCertificate extends VeilgateCertPayload {
  raw: string;
}

export type VeilgateCertFailureCode =
  | 'malformed'
  | 'bad-signature'
  | 'expired'
  | 'not-yet-valid'
  | 'revoked'
  | 'issuer'
  | 'pub';

export class VeilgateCertError extends Error {
  readonly code: VeilgateCertFailureCode;
  constructor(code: VeilgateCertFailureCode, message: string) {
    super(message);
    this.name = 'VeilgateCertError';
    this.code = code;
  }
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function jtiFromRandom(random: (n: number) => Uint8Array): string {
  const bytes = random(JTI_BYTES);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export interface IssueCertificateOptions {
  sub: string;
  /** Raw Ed25519 public key bytes or base64url of the 32-byte key. */
  pub: string | Uint8Array;
  ttlSeconds?: number;
  days?: number;
  iat?: number;
  now?: number;
  jti?: string;
  iss?: string;
  random?: (length: number) => Uint8Array;
}

export async function issueVeilgateCertificate(
  caSigningKey: KeyMaterial,
  options: IssueCertificateOptions
): Promise<VeilgateCertificate> {
  const sub = options.sub?.trim();
  if (!sub || sub.length > 200) {
    throw new VeilgateCertError('malformed', 'sub must be a non-empty string of at most 200 characters');
  }
  const pubBytes =
    typeof options.pub === 'string'
      ? fromBase64Url(options.pub, 'holder public key')
      : options.pub;
  if (pubBytes.length !== 32) {
    throw new VeilgateCertError('pub', 'holder public key must be 32 bytes');
  }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const iat = options.iat ?? now;
  const ttl = options.ttlSeconds ?? Math.round((options.days ?? 90) * 86400);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new VeilgateCertError('malformed', 'certificate lifetime must be positive');
  }
  const jti = options.jti ?? jtiFromRandom(options.random ?? randomBytes);
  if (!/^[0-9a-f]{16}$/.test(jti)) {
    throw new VeilgateCertError('malformed', 'jti must be 16 lowercase hex characters');
  }
  const payload: VeilgateCertPayload = {
    sub,
    pub: toBase64Url(pubBytes),
    iat,
    exp: iat + ttl,
    jti,
    iss: options.iss ?? VEILGATE_CERT_ISSUER
  };
  const raw = await encodeJws({ alg: VEILGATE_CERT_ALG, typ: VEILGATE_CERT_TYP }, payload, caSigningKey);
  return { ...payload, raw };
}

export interface VerifyCertificateOptions {
  now?: number;
  clockSkewSeconds?: number;
  revoked?: Iterable<string>;
  /** Pin the issuer when configured; otherwise the issuer is informational. */
  iss?: string | null;
}

export interface VerifiedCertificate {
  sub: string;
  pub: string;
  pubBytes: Uint8Array;
  iat: number;
  exp: number;
  jti: string;
  iss: string;
  raw: string;
}

/**
 * Verify signature, lifetime, payload shape, and optionally revocation and
 * issuer. The gate never calls this: only the auth-side login adapter does.
 */
export async function verifyVeilgateCertificate(
  certificate: string,
  caPublicKey: KeyMaterial,
  options: VerifyCertificateOptions = {}
): Promise<VerifiedCertificate> {
  let parts;
  try {
    parts = await verifyJws<{ alg: string; typ?: string }, VeilgateCertPayload>(
      certificate,
      caPublicKey,
      { alg: VEILGATE_CERT_ALG, typ: VEILGATE_CERT_TYP }
    );
  } catch (error) {
    if (error instanceof JwsError) {
      const code: VeilgateCertFailureCode =
        error.code === 'bad-signature' ? 'bad-signature' : 'malformed';
      throw new VeilgateCertError(code, `certificate rejected: ${error.message}`);
    }
    throw new VeilgateCertError('malformed', `certificate rejected: ${(error as Error).message}`);
  }
  const payload = parts.payload;
  if (typeof payload !== 'object' || payload === null) {
    throw new VeilgateCertError('malformed', 'certificate payload must be a JSON object');
  }
  const { sub, pub, iat, exp, jti, iss } = payload;
  if (typeof sub !== 'string' || sub.length === 0) {
    throw new VeilgateCertError('malformed', 'certificate has no valid sub');
  }
  if (typeof pub !== 'string') {
    throw new VeilgateCertError('malformed', 'certificate has no pub');
  }
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) {
    throw new VeilgateCertError('malformed', 'certificate iat/exp must be integer seconds');
  }
  if (typeof jti !== 'string' || jti.length === 0) {
    throw new VeilgateCertError('malformed', 'certificate has no jti');
  }
  if (typeof iss !== 'string' || iss.length === 0) {
    throw new VeilgateCertError('malformed', 'certificate has no iss');
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 300;
  if (exp < now) {
    throw new VeilgateCertError('expired', 'certificate expired');
  }
  if (iat > now + skew) {
    throw new VeilgateCertError('not-yet-valid', 'certificate is not valid yet');
  }
  if (options.iss !== undefined && options.iss !== null && iss !== options.iss) {
    throw new VeilgateCertError('issuer', 'certificate issuer is not trusted');
  }
  if (options.revoked) {
    for (const revokedJti of options.revoked) {
      if (revokedJti === jti) throw new VeilgateCertError('revoked', 'certificate has been revoked');
    }
  }
  let pubBytes: Uint8Array;
  try {
    pubBytes = fromBase64Url(pub, 'certificate pub');
  } catch {
    throw new VeilgateCertError('pub', 'certificate pub is not valid base64url');
  }
  if (pubBytes.length !== 32) {
    throw new VeilgateCertError('pub', 'certificate pub must decode to 32 bytes');
  }
  return { sub, pub, pubBytes, iat, exp, jti, iss, raw: certificate.trim() };
}

export function decodeVeilgateCertificate(certificate: string): VeilgateCertPayload {
  const parts = certificate.trim().split('.');
  if (parts.length !== 3) throw new VeilgateCertError('malformed', 'not a compact JWS');
  let text: string;
  try {
    text = utf8Decode(fromBase64Url(parts[1] as string, 'certificate payload'));
  } catch (error) {
    throw new VeilgateCertError('malformed', `certificate payload is not decodable: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as VeilgateCertPayload;
  } catch {
    throw new VeilgateCertError('malformed', 'certificate payload is not JSON');
  }
}
