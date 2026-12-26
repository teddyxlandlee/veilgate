/**
 * Aliyun OSS Signature Version 4 (`OSS4-HMAC-SHA256`) using Web Crypto only.
 *
 * The adapter deliberately signs every request immediately before sending it
 * and never stores or reuses a signed request across methods. OSS binds the
 * HTTP verb into the canonical request; a platform that rewrites GET to HEAD
 * (or HEAD to GET) turns a valid signature into `SignatureDoesNotMatch`.
 *
 * Only V4 is implemented. The payload hash is always `UNSIGNED-PAYLOAD`,
 * because OSS rejects a real SHA-256 value for `x-oss-content-sha256`.
 */

import {
  arrayBufferView,
  bytesToHex,
  sha256HexOfString,
  utf8Encode
} from '@veilgate/core';

export const OSS_V4_ALGORITHM = 'OSS4-HMAC-SHA256';
export const OSS_UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

export interface AliyunOssCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  /** STS temporary credential token, when present. */
  securityToken?: string;
}

export interface SignAliyunOssV4RequestInput {
  method: string;
  /**
   * The OSS resource path, including the bucket even when the bucket is in the
   * virtual-hosted hostname: `/bucket/key` (or `/bucket/` for a bucket-level
   * operation).
   */
  canonicalUri: string;
  /** Query parameters. Values are RFC 3986 encoded and sorted by encoded name. */
  query?: Record<string, string | number | undefined | null>;
  headers?: Record<string, string>;
  credentials: AliyunOssCredentials;
  /** Region ID or endpoint label; normalized by {@link signingRegion}. */
  region: string;
  /** Signing timestamp. Defaults to now; injectable for deterministic tests. */
  date?: Date;
}

export interface SignedAliyunOssV4Request {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  scope: string;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function validDate(date: Date): Date {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new Error('OSS signing date is invalid');
  }
  return date;
}

/** `20260924T103000Z` */
export function ossDateStamp(date: Date): string {
  const value = validDate(date);
  return (
    `${value.getUTCFullYear()}${pad2(value.getUTCMonth() + 1)}${pad2(value.getUTCDate())}` +
    `T${pad2(value.getUTCHours())}${pad2(value.getUTCMinutes())}${pad2(value.getUTCSeconds())}Z`
  );
}

/** `20260924` */
export function ossDateShort(date: Date): string {
  const value = validDate(date);
  return `${value.getUTCFullYear()}${pad2(value.getUTCMonth() + 1)}${pad2(value.getUTCDate())}`;
}

/** RFC 3986 encoding as required by OSS: space -> %20 and `~` left unescaped. */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** OSS keeps `/` separators unencoded in the canonical URI. */
export function encodeOssPath(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return normalized
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

/**
 * Canonical query string: encoded names and values, sorted by encoded name.
 * A parameter without a value is represented by its name only, matching the
 * OSS V4 SDKs and the server's canonicalization.
 */
export function canonicalQueryString(
  query: Record<string, string | number | undefined | null> | undefined
): string {
  if (!query) return '';
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    entries.push([encodeRfc3986(key), encodeRfc3986(String(value))]);
  }
  entries.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return entries
    .map(([key, value]) => (value.length === 0 ? key : `${key}=${value}`))
    .join('&');
}

/**
 * The headers OSS V4 always signs: every `x-oss-*`, plus `content-type` and
 * `content-md5`. `x-oss-content-sha256` is required and therefore must not be
 * repeated in `AdditionalHeaders` (the Authorization header omits the empty
 * AdditionalHeaders component entirely).
 */
export function canonicalHeaders(headers: Record<string, string>): string {
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith('x-oss-') && lower !== 'content-type' && lower !== 'content-md5') {
      continue;
    }
    entries.push([lower, value.trim()]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.map(([name, value]) => `${name}:${value}\n`).join('');
}

const GLOBAL_ENDPOINT_LABELS = new Set(['accelerate', 'accelerate-overseas']);

/**
 * Convert a region ID or endpoint label to the region ID used in the credential
 * scope. `oss-cn-shanghai` -> `cn-shanghai`; `oss-accelerate` is rejected
 * because it does not name a region.
 */
export function signingRegion(regionOrEndpoint: string): string {
  const trimmed = regionOrEndpoint.trim();
  const label = (trimmed.includes('.') ? trimmed.split('.')[0] : trimmed) ?? '';
  const regionId = label.replace(/^oss-/, '').replace(/-(internal|dualstack)$/, '');
  if (!regionId || GLOBAL_ENDPOINT_LABELS.has(regionId)) {
    throw new Error(
      `cannot derive a signing region from ${JSON.stringify(regionOrEndpoint)}; ` +
        'pass the bucket region (for example "oss-cn-shanghai") separately from an accelerate endpoint'
    );
  }
  return regionId;
}

/** Default virtual-hosted endpoint for a region ID or endpoint label. */
export function defaultEndpoint(region: string): string {
  const trimmed = region.trim();
  if (!trimmed) throw new Error('region must not be empty');
  if (trimmed.includes('.')) return `https://${trimmed}`;
  const label = trimmed.startsWith('oss-') ? trimmed : `oss-${trimmed}`;
  return `https://${label}.aliyuncs.com`;
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto (crypto.subtle) is unavailable');
  const cryptoKey = await subtle.importKey(
    'raw',
    arrayBufferView(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await subtle.sign('HMAC', cryptoKey, arrayBufferView(utf8Encode(message)));
  return new Uint8Array(signature);
}

/** `aliyun_v4<secret>` -> date -> region -> `oss` -> `aliyun_v4_request`. */
export async function deriveSigningKey(
  accessKeySecret: string,
  shortDate: string,
  region: string
): Promise<Uint8Array> {
  const dateKey = await hmacSha256(utf8Encode(`aliyun_v4${accessKeySecret}`), shortDate);
  const regionKey = await hmacSha256(dateKey, region);
  const serviceKey = await hmacSha256(regionKey, 'oss');
  return hmacSha256(serviceKey, 'aliyun_v4_request');
}

export async function signAliyunOssV4Request(
  input: SignAliyunOssV4RequestInput
): Promise<SignedAliyunOssV4Request> {
  const date = validDate(input.date ?? new Date());
  const dateStamp = ossDateStamp(date);
  const shortDate = ossDateShort(date);
  const region = signingRegion(input.region);
  const method = input.method.toUpperCase();
  if (!method) throw new Error('OSS request method must not be empty');

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  headers['x-oss-date'] = dateStamp;
  headers['x-oss-content-sha256'] = OSS_UNSIGNED_PAYLOAD;
  if (input.credentials.securityToken) {
    headers['x-oss-security-token'] = input.credentials.securityToken;
  }

  const canonicalUri = encodeOssPath(input.canonicalUri);
  const canonicalQuery = canonicalQueryString(input.query);
  const canonicalHeaderBlock = canonicalHeaders(headers);
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaderBlock,
    '',
    OSS_UNSIGNED_PAYLOAD
  ].join('\n');

  const scope = `${shortDate}/${region}/oss/aliyun_v4_request`;
  const stringToSign = [
    OSS_V4_ALGORITHM,
    dateStamp,
    scope,
    await sha256HexOfString(canonicalRequest)
  ].join('\n');
  const signingKey = await deriveSigningKey(
    input.credentials.accessKeySecret,
    shortDate,
    region
  );
  const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

  headers.authorization =
    `${OSS_V4_ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope},` +
    `Signature=${signature}`;

  return { headers, canonicalRequest, stringToSign, scope };
}
