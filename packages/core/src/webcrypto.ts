/**
 * WebCrypto helpers for Ed25519. Key material may arrive as a CryptoKey, raw
 * SPKI/PKCS#8 bytes, PEM text, or base64(PEM), which is how deployment
 * environments carry keys.
 */

import { arrayBufferView, fromBase64 } from './bytes.js';

const ED25519: AlgorithmIdentifier = { name: 'Ed25519' } as AlgorithmIdentifier;
const subtle = (): SubtleCrypto => {
  const value = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!value) throw new Error('Web Crypto (crypto.subtle) is unavailable');
  return value;
};

export type KeyMaterial = CryptoKey | string | Uint8Array;

function isCryptoKeyLike(value: unknown): value is CryptoKey {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CryptoKey).type === 'string' &&
    typeof (value as CryptoKey).algorithm === 'object'
  );
}

function pemBody(text: string, label: string): string {
  const pattern = new RegExp(
    `-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`,
    'm'
  );
  const match = pattern.exec(text);
  if (!match) throw new Error(`missing PEM block for ${label}`);
  return (match[1] ?? '').replace(/\s+/g, '');
}

function decodeKeyInput(material: string): Uint8Array {
  const text = material.trim();
  if (text.includes('-----BEGIN')) {
    const label = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(text)?.[1]?.trim() ?? '';
    if (label === 'PUBLIC KEY') return fromBase64(pemBody(text, 'PUBLIC KEY'), 'public key PEM');
    if (label === 'PRIVATE KEY') return fromBase64(pemBody(text, 'PRIVATE KEY'), 'private key PEM');
    throw new Error(`unsupported PEM block ${label || '(unknown)'}`);
  }
  // Deployment env values are often base64(PEM). Accept a bare base64 body as
  // DER, which also makes raw-key fixtures compact.
  return fromBase64(text, 'key material');
}

export async function importVerifyKey(material: KeyMaterial): Promise<CryptoKey> {
  if (isCryptoKeyLike(material)) return material;
  let bytes: Uint8Array;
  if (typeof material === 'string') {
    bytes = decodeKeyInput(material);
  } else {
    bytes = material;
  }
  // Raw Ed25519 public keys are 32 bytes. Everything else is SPKI DER.
  if (bytes.length === 32) {
    return subtle().importKey('raw', arrayBufferView(bytes), ED25519, false, ['verify']);
  }
  return subtle().importKey('spki', arrayBufferView(bytes), ED25519, false, ['verify']);
}

export async function importSigningKey(material: KeyMaterial): Promise<CryptoKey> {
  if (isCryptoKeyLike(material)) return material;
  let bytes: Uint8Array;
  if (typeof material === 'string') {
    bytes = decodeKeyInput(material);
  } else {
    bytes = material;
  }
  return subtle().importKey('pkcs8', arrayBufferView(bytes), ED25519, false, ['sign']);
}

export async function generateEd25519KeyPair(): Promise<CryptoKeyPair> {
  return (await subtle().generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
}

export async function exportSpkiPublicKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey('spki', key));
}

export async function exportPkcs8PrivateKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey('pkcs8', key));
}

export async function exportRawPublicKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey('raw', key));
}

export async function signEd25519(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().sign(ED25519, key, arrayBufferView(message)));
}

export async function verifyEd25519(
  key: CryptoKey,
  signature: Uint8Array,
  message: Uint8Array
): Promise<boolean> {
  try {
    return await subtle().verify(ED25519, key, arrayBufferView(signature), arrayBufferView(message));
  } catch {
    return false;
  }
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj?.getRandomValues) throw new Error('crypto.getRandomValues is unavailable');
  cryptoObj.getRandomValues(out);
  return out;
}

/** Convert an environment value containing base64(PEM) into plain PEM text. */
export function materialFromEnv(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed;
  try {
    const decoded = fromBase64(trimmed, 'key material');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
    if (text.includes('-----BEGIN')) return text;
  } catch {
    // fall through: the caller may be passing a base64url raw key
  }
  return trimmed;
}
