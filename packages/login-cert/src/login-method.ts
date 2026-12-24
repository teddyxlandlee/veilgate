/** Veilgate certificate login adapter with revocation lookup and fail-closed policy. */

import {
  ObjectNotFoundError,
  fromBase64Url,
  importVerifyKey,
  utf8Encode,
  verifyEd25519,
  type KeyMaterial
} from '@veilgate/core';
import {
  LoginError,
  type LoginContext,
  type LoginInput,
  type LoginMethod,
  type LoginPrincipal
} from '@veilgate/auth';
import {
  VeilgateCertError,
  verifyVeilgateCertificate,
  type VerifiedCertificate
} from './cert.js';

export const VEILGATE_CERT_LOGIN_METHOD = 'veilgate-certificate';
export const DEFAULT_REVOKED_KEY = '_auth/revoked.json';
export const DEFAULT_REVOKED_TTL_SECONDS = 300;
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 30;

export interface VeilgateCertLoginOptions {
  /** CA public key: CryptoKey, PEM, base64(PEM), raw 32 bytes, or SPKI DER. */
  caPublicKey: KeyMaterial;
  revokedKey?: string;
  revokedTtlSeconds?: number;
  /** Used by tests and local harnesses; production uses server time. */
  timestampToleranceSeconds?: number;
  expectedIssuer?: string | null;
  clockSkewSeconds?: number;
  /** Disable the local revocation list for deployments that rely on IdP state. */
  revocationCheck?: boolean;
}

interface RevokedCache {
  revoked: Set<string>;
  fetchedAt: number;
}

function parseRevokedList(text: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('revocation list is not JSON');
  }
  const raw = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { revoked?: unknown }).revoked)
      ? (parsed as { revoked: unknown[] }).revoked
      : null;
  if (!raw) throw new Error('revocation list has no revoked array');
  const out = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string') throw new Error('revocation list contains a non-string jti');
    out.add(value);
  }
  return out;
}

function validBody(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

async function verifyHolderProof(
  certificate: VerifiedCertificate,
  signature: string,
  message: string
): Promise<boolean> {
  let signatureBytes: Uint8Array;
  try {
    signatureBytes = fromBase64Url(signature, 'signature');
  } catch {
    return false;
  }
  if (signatureBytes.length !== 64) return false;
  try {
    const holderKey = await importVerifyKey(certificate.pubBytes);
    return await verifyEd25519(holderKey, signatureBytes, utf8Encode(message));
  } catch {
    return false;
  }
}

export class VeilgateCertificateLoginMethod implements LoginMethod {
  readonly credentialCustody = 'origin-local-reusable-secret' as const;
  private readonly caPublicKey: KeyMaterial;
  private readonly revokedKey: string;
  private readonly revokedTtlSeconds: number;
  private readonly timestampToleranceSeconds: number;
  private readonly expectedIssuer: string | null;
  private readonly clockSkewSeconds: number;
  private readonly revocationCheck: boolean;
  private revokedCache: RevokedCache | undefined;

  constructor(options: VeilgateCertLoginOptions) {
    this.caPublicKey = options.caPublicKey;
    this.revokedKey = options.revokedKey ?? DEFAULT_REVOKED_KEY;
    this.revokedTtlSeconds = options.revokedTtlSeconds ?? DEFAULT_REVOKED_TTL_SECONDS;
    this.timestampToleranceSeconds =
      options.timestampToleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
    this.expectedIssuer = options.expectedIssuer ?? null;
    this.clockSkewSeconds = options.clockSkewSeconds ?? 300;
    this.revocationCheck = options.revocationCheck ?? true;
  }

  private async revokedList(ctx: LoginContext): Promise<Set<string>> {
    if (!this.revocationCheck) return new Set();
    const cache = this.revokedCache;
    if (cache && ctx.now - cache.fetchedAt < this.revokedTtlSeconds) return cache.revoked;
    try {
      const stored = await ctx.reader.get(this.revokedKey);
      const revoked = parseRevokedList(new TextDecoder('utf-8', { fatal: true }).decode(stored.body));
      this.revokedCache = { revoked, fetchedAt: ctx.now };
      return revoked;
    } catch (error) {
      if (error instanceof ObjectNotFoundError) {
        const revoked = new Set<string>();
        this.revokedCache = { revoked, fetchedAt: ctx.now };
        return revoked;
      }
      // Only a still-valid cache may rescue a failed read. A cold (or expired)
      // cache fails closed.
      if (this.revokedCache && ctx.now - this.revokedCache.fetchedAt < this.revokedTtlSeconds) {
        return this.revokedCache.revoked;
      }
      ctx.log('revocation-unavailable', {
        reason: error instanceof Error ? error.name : 'error'
      });
      throw new LoginError(503, 'revocation-unavailable', '暂时无法读取吊销列表，请稍后重试');
    }
  }

  async verifyLogin(input: LoginInput, ctx: LoginContext): Promise<LoginPrincipal> {
    const body = input.body;
    if (!validBody(body)) {
      throw new LoginError(400, 'bad-request', '请求体必须是 JSON 对象');
    }
    const { certificate: certificateRaw, timestamp, host, signature } = body;
    if (
      typeof certificateRaw !== 'string' ||
      certificateRaw.length < 32 ||
      certificateRaw.length > 8192
    ) {
      throw new LoginError(401, 'certificate-missing', '缺少或不合法的 certificate');
    }
    if (typeof signature !== 'string' || signature.length === 0 || signature.length > 512) {
      throw new LoginError(401, 'signature-missing', '缺少或不合法的 signature');
    }
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
      throw new LoginError(401, 'timestamp-missing', '缺少或不合法的 timestamp');
    }
    if (typeof host !== 'string' || host.length === 0 || host.length > 255) {
      throw new LoginError(401, 'host-missing', '缺少或不合法的 host');
    }

    // The proof is bound to the configured login origin. Do not accept a port,
    // another host, or a value derived from the request's Host header.
    const hostValue = host.trim().toLowerCase();
    if (hostValue !== ctx.audience) {
      throw new LoginError(401, 'host-mismatch', `host 必须为 ${ctx.audience}`);
    }

    let certificate: VerifiedCertificate;
    try {
      certificate = await verifyVeilgateCertificate(certificateRaw, this.caPublicKey, {
        now: ctx.now,
        clockSkewSeconds: this.clockSkewSeconds,
        iss: this.expectedIssuer
      });
    } catch (error) {
      const code =
        error instanceof VeilgateCertError && error.code === 'expired'
          ? 'certificate-expired'
          : 'certificate-invalid';
      ctx.log('verify-cert-rejected', {
        reason: error instanceof VeilgateCertError ? error.code : 'error'
      });
      throw new LoginError(401, code, '证书校验失败');
    }

    // Revocation is checked before the holder proof, matching the documented
    // order: the signature must not be accepted from a revoked certificate.
    const revoked = await this.revokedList(ctx);
    if (revoked.has(certificate.jti)) {
      ctx.log('verify-revoked');
      throw new LoginError(401, 'certificate-revoked', '证书已被吊销');
    }

    const skew = Math.abs(ctx.now - Math.floor(timestamp));
    if (skew > this.timestampToleranceSeconds) {
      throw new LoginError(
        401,
        'timestamp-skew',
        `timestamp 与服务器时间相差 ${skew} 秒，超过 ±${this.timestampToleranceSeconds} 秒`
      );
    }

    const message = `${Math.floor(timestamp)}|${hostValue}`;
    const proofOk = await verifyHolderProof(certificate, signature, message);
    if (!proofOk) {
      ctx.log('verify-proof-failed');
      throw new LoginError(401, 'signature-invalid', '私钥签名校验失败（signature 未覆盖 timestamp|host）');
    }

    return {
      sub: certificate.sub,
      jti: certificate.jti,
      method: VEILGATE_CERT_LOGIN_METHOD
    };
  }
}
