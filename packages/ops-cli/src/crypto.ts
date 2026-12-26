/** Certificate and key-format helpers built on @veilgate/core and @veilgate/login-cert. */

import {
  exportPkcs8PrivateKey,
  exportRawPublicKey,
  exportSpkiPublicKey,
  generateEd25519KeyPair,
  importSigningKey,
  importVerifyKey
} from '@veilgate/core';
import {
  VEILGATE_CERT_ISSUER,
  issueVeilgateCertificate,
  verifyVeilgateCertificate,
  type VeilgateCertificate
} from '@veilgate/login-cert';
import { toPem } from './state.js';
import { OpsCliError } from './types.js';

/**
 * Return a single-line base64(SPKI/PKCS#8 DER) env value.
 * @veilgate/core's key import accepts PEM text or base64(DER), not base64(PEM).
 */
export function toEnvKeyMaterial(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('-----BEGIN')) {
    const match = /-----BEGIN [A-Z0-9 ]+-----([\s\S]*?)-----END [A-Z0-9 ]+-----/.exec(trimmed);
    if (!match) throw new OpsCliError('invalid-key-format', 'malformed PEM block');
    return (match[1] ?? '').replace(/\s+/g, '');
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
    const decoded = Buffer.from(trimmed, 'base64');
    // Reject base64(PEM) rather than emitting a value the runtime would reject.
    if (decoded.includes(Buffer.from('-----BEGIN'))) {
      throw new OpsCliError('invalid-key-format', 'expected PEM or base64(DER), got base64(PEM)');
    }
    return trimmed;
  }
  throw new OpsCliError('invalid-key-format', 'key material must be PEM or base64(DER)');
}

export interface IssuedUserMaterial {
  userPrivatePem: string;
  userPublicPem: string;
  certificate: VeilgateCertificate;
}

export async function issueUserCertificate(
  caPrivatePem: string,
  options: {
    sub: string;
    days?: number;
    ttlSeconds?: number;
    jti?: string;
    now?: number;
    issuer?: string;
  }
): Promise<IssuedUserMaterial> {
  const pair = await generateEd25519KeyPair();
  const userPrivatePem = toPem('PRIVATE KEY', await exportPkcs8PrivateKey(pair.privateKey));
  const userPublicPem = toPem('PUBLIC KEY', await exportSpkiPublicKey(pair.publicKey));
  const rawPub = await exportRawPublicKey(pair.publicKey);
  const caKey = await importSigningKey(caPrivatePem);
  const certificate = await issueVeilgateCertificate(caKey, {
    sub: options.sub,
    pub: rawPub,
    ...(options.days !== undefined ? { days: options.days } : {}),
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    ...(options.jti !== undefined ? { jti: options.jti } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.issuer !== undefined ? { iss: options.issuer } : {})
  });
  return { userPrivatePem, userPublicPem, certificate };
}

export async function verifyCertificateText(
  certificate: string,
  caPublicPem: string,
  options: { now?: number; issuer?: string | null } = {}
): Promise<VeilgateCertificate> {
  const caKey = await importVerifyKey(caPublicPem);
  try {
    const verified = await verifyVeilgateCertificate(certificate, caKey, {
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.issuer !== undefined ? { iss: options.issuer } : {})
    });
    return { ...verified, raw: certificate.trim() };
  } catch (error) {
    const code = error instanceof Error && error.name === 'VeilgateCertError' ? error.message : 'certificate rejected';
    throw new OpsCliError('certificate-verification-failed', code);
  }
}

export const DEFAULT_ISSUER = VEILGATE_CERT_ISSUER;
