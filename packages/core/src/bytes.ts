/** Small byte/base64url helpers shared by the JWS and session code. */

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_LOOKUP: Record<string, number> = Object.create(null);
for (let i = 0; i < B64URL.length; i += 1) B64URL_LOOKUP[B64URL[i] as string] = i;

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string, label = 'base64url'): Uint8Array {
  if (typeof text !== 'string') throw new Error(`${label} is not a string`);
  const cleaned = text.trim();
  if (!/^[A-Za-z0-9_-]*$/.test(cleaned)) {
    throw new Error(`${label} contains non-base64url characters`);
  }
  if (cleaned.length % 4 === 1) throw new Error(`${label} has an invalid length`);
  const padded = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cleaned.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error(`${label} is not valid base64url`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Parse the standard base64 bodies used by PEM. */
export function fromBase64(text: string, label = 'base64'): Uint8Array {
  const cleaned = text.replace(/[\t\n\r ]+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new Error(`${label} is not valid base64`);
  }
  try {
    const binary = atob(cleaned);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    throw new Error(`${label} is not valid base64`);
  }
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function arrayBufferView(bytes: Uint8Array): ArrayBuffer {
  // Copy: a subarray view can carry a larger backing buffer, and some runtimes
  // hand that backing buffer to the caller and expose surrounding bytes.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
