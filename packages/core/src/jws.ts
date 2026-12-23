/**
 * JWS Compact Serialization with EdDSA (Ed25519). Used for session tokens and
 * by optional credential adapters.
 */

import { fromBase64Url, toBase64Url, utf8Decode, utf8Encode } from './bytes.js';
import {
  importSigningKey,
  importVerifyKey,
  signEd25519,
  verifyEd25519,
  type KeyMaterial
} from './webcrypto.js';

export interface JwsHeader {
  alg: string;
  typ?: string;
  kid?: string;
  [key: string]: unknown;
}

export interface JwsParts<THeader extends JwsHeader = JwsHeader, TPayload = unknown> {
  header: THeader;
  payload: TPayload;
  signingInput: string;
  signature: Uint8Array;
}

export interface JwsVerifyOptions {
  /** Expected alg. `null` skips the check entirely; default is EdDSA. */
  alg?: string | null;
  /** Expected typ, when pinned. */
  typ?: string | null;
}

export class JwsError extends Error {
  readonly code: 'malformed' | 'alg' | 'typ' | 'bad-signature';
  constructor(code: JwsError['code'], message: string) {
    super(message);
    this.name = 'JwsError';
    this.code = code;
  }
}

function decodeSegment(segment: string, label: string): unknown {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(segment, label);
  } catch (error) {
    throw new JwsError('malformed', `${label}: ${(error as Error).message}`);
  }
  let text: string;
  try {
    text = utf8Decode(bytes);
  } catch {
    throw new JwsError('malformed', `${label} is not UTF-8`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new JwsError('malformed', `${label} is not JSON`);
  }
}

function split(token: string): readonly [string, string, string] {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new JwsError('malformed', 'compact JWS must have three non-empty segments');
  }
  return [parts[0] as string, parts[1] as string, parts[2] as string];
}

export function decodeJws<THeader extends JwsHeader = JwsHeader, TPayload = unknown>(
  token: string
): JwsParts<THeader, TPayload> {
  const [headerSegment, payloadSegment, signatureSegment] = split(token);
  const header = decodeSegment(headerSegment, 'header') as THeader;
  if (typeof header !== 'object' || header === null || typeof header.alg !== 'string') {
    throw new JwsError('malformed', 'JWS header must be an object with string "alg"');
  }
  const payload = decodeSegment(payloadSegment, 'payload') as TPayload;
  const signature = fromBase64Url(signatureSegment, 'signature');
  return {
    header,
    payload,
    signingInput: `${headerSegment}.${payloadSegment}`,
    signature
  };
}

export async function encodeJws(
  header: JwsHeader,
  payload: unknown,
  signingKey: KeyMaterial
): Promise<string> {
  const key = await importSigningKey(signingKey);
  const headerSegment = toBase64Url(utf8Encode(JSON.stringify(header)));
  const payloadSegment = toBase64Url(utf8Encode(JSON.stringify(payload)));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = await signEd25519(key, utf8Encode(signingInput));
  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Verify a JWS. The algorithm is pinned, never selected from the header beyond
 * an exact match, which rules out algorithm-confusion attacks.
 */
export async function verifyJws<THeader extends JwsHeader = JwsHeader, TPayload = unknown>(
  token: string,
  verifyKey: KeyMaterial,
  options: JwsVerifyOptions = {}
): Promise<JwsParts<THeader, TPayload>> {
  const parts = decodeJws<THeader, TPayload>(token);
  const expectedAlg = options.alg === undefined ? 'EdDSA' : options.alg;
  if (expectedAlg !== null) {
    if (expectedAlg !== 'EdDSA') throw new JwsError('alg', 'only EdDSA is supported');
    if (parts.header.alg !== expectedAlg) {
      throw new JwsError('alg', `unexpected JWS alg ${JSON.stringify(parts.header.alg)}`);
    }
  }
  if (options.typ !== undefined && options.typ !== null && parts.header.typ !== options.typ) {
    throw new JwsError('typ', `unexpected JWS typ ${JSON.stringify(parts.header.typ)}`);
  }
  const key = await importVerifyKey(verifyKey);
  const ok = await verifyEd25519(key, parts.signature, utf8Encode(parts.signingInput));
  if (!ok) throw new JwsError('bad-signature', 'JWS signature verification failed');
  return parts;
}

export async function tryVerifyJws<THeader extends JwsHeader = JwsHeader, TPayload = unknown>(
  token: string,
  verifyKey: KeyMaterial,
  options: JwsVerifyOptions = {}
): Promise<JwsParts<THeader, TPayload> | null> {
  try {
    return await verifyJws<THeader, TPayload>(token, verifyKey, options);
  } catch {
    return null;
  }
}
