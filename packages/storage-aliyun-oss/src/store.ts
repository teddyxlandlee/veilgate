/**
 * Aliyun OSS adapter implementing Veilgate's `ObjectStore` port.
 *
 * The implementation intentionally uses only `fetch` and Web Crypto: no OSS
 * SDK, no platform globals, and no Node built-ins. Every request is signed
 * immediately before it is sent, using the same method value that is passed to
 * `fetch`. OSS binds the verb into the signature, so the adapter also asks the
 * platform not to cache or redirect the request (`cache: 'no-store'`,
 * `redirect: 'manual'`). A platform cache that shares GET/HEAD entries, or a
 * CDN that rewrites either verb, would otherwise turn a valid signature into
 * `SignatureDoesNotMatch`.
 */

import {
  ObjectNotFoundError,
  ObjectStoreUnavailableError,
  arrayBufferView,
  type ObjectHead,
  type ObjectListItem,
  type ObjectStore,
  type StoredObject,
  type StreamedObject
} from '@veilgate/core';
import {
  canonicalQueryString,
  defaultEndpoint,
  encodeOssPath,
  signAliyunOssV4Request,
  signingRegion,
  type AliyunOssCredentials,
  type SignedAliyunOssV4Request
} from './sign.js';

export interface AliyunOssObjectStoreOptions {
  /** Region ID (`cn-shanghai`) or endpoint label (`oss-cn-shanghai`). */
  region: string;
  bucket: string;
  credentials: AliyunOssCredentials;
  /** Override for tests or an accelerate endpoint; must be an https origin. */
  endpoint?: string;
  /** Injectable fetch for tests and non-standard runtimes. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to 30,000. */
  timeoutMs?: number;
  /** Injectable clock for deterministic signatures. */
  now?: () => Date;
}

export type AliyunOssStoreError = ObjectNotFoundError | ObjectStoreUnavailableError;

type OssMethod = 'GET' | 'HEAD' | 'PUT' | 'DELETE';

interface RequestOptions {
  body?: Uint8Array;
  contentType?: string;
  cacheControl?: string;
  query?: Record<string, string | number | undefined | null>;
}

interface ListPage {
  items: ObjectListItem[];
  truncated: boolean;
  nextToken?: string;
}

function validateRegion(region: unknown): string {
  if (typeof region !== 'string' || region.trim().length === 0) {
    throw new Error('Aliyun OSS region must be a non-empty string');
  }
  const trimmed = region.trim();
  // This also rejects accelerate labels, which do not name a signing region.
  signingRegion(trimmed);
  return trimmed;
}

function validateBucket(bucket: unknown): string {
  if (typeof bucket !== 'string') {
    throw new Error('Aliyun OSS bucket must be a non-empty string');
  }
  const trimmed = bucket.trim();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(trimmed)) {
    throw new Error('Aliyun OSS bucket must be 3-63 lowercase letters, digits, or hyphens');
  }
  return trimmed;
}

function validateCredentials(credentials: unknown): AliyunOssCredentials {
  if (typeof credentials !== 'object' || credentials === null) {
    throw new Error('Aliyun OSS credentials are required');
  }
  const value = credentials as Partial<AliyunOssCredentials>;
  if (typeof value.accessKeyId !== 'string' || value.accessKeyId.length === 0) {
    throw new Error('Aliyun OSS accessKeyId must be a non-empty string');
  }
  if (typeof value.accessKeySecret !== 'string' || value.accessKeySecret.length === 0) {
    throw new Error('Aliyun OSS accessKeySecret must be a non-empty string');
  }
  if (
    value.securityToken !== undefined &&
    (typeof value.securityToken !== 'string' || value.securityToken.length === 0)
  ) {
    throw new Error('Aliyun OSS securityToken must be a non-empty string when provided');
  }
  return {
    accessKeyId: value.accessKeyId,
    accessKeySecret: value.accessKeySecret,
    ...(value.securityToken !== undefined ? { securityToken: value.securityToken } : {})
  };
}

function validateEndpoint(endpoint: unknown): URL {
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw new Error('Aliyun OSS endpoint must be a non-empty https origin');
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Aliyun OSS endpoint must be an absolute https origin');
  }
  if (url.protocol !== 'https:') {
    throw new Error('Aliyun OSS endpoint must use https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Aliyun OSS endpoint must not contain credentials, a query, or a hash');
  }
  if (url.pathname !== '/' || !url.hostname) {
    throw new Error('Aliyun OSS endpoint must be an origin without a path');
  }
  return url;
}

function validateTimeout(timeoutMs: unknown): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Aliyun OSS timeoutMs must be a positive finite number');
  }
  return timeoutMs;
}

function safeErrorName(error: unknown): string {
  const name = error instanceof Error && error.name ? error.name : 'Error';
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : 'Error';
}

function safeOssCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value : undefined;
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const codePoint = entity.startsWith('#x')
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    try {
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    } catch {
      return '';
    }
  });
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? decodeXml(match[1] ?? '') : undefined;
}

function etagFrom(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
  return unquoted || undefined;
}

function parseListPage(xml: string): ListPage {
  const items: ObjectListItem[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1] ?? '';
    const key = xmlValue(block, 'Key');
    if (!key) continue;
    const rawSize = Number(xmlValue(block, 'Size') ?? '0');
    const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0;
    const etag = etagFrom(xmlValue(block, 'ETag'));
    const lastModified = xmlValue(block, 'LastModified');
    items.push({
      key,
      size,
      ...(etag !== undefined ? { etag } : {}),
      ...(lastModified ? { lastModified } : {})
    });
  }
  const truncated = (xmlValue(xml, 'IsTruncated') ?? 'false') === 'true';
  const nextToken = xmlValue(xml, 'NextContinuationToken');
  return {
    items,
    truncated,
    ...(nextToken ? { nextToken } : {})
  };
}

function contentLength(response: Response): number | undefined {
  const raw = response.headers.get('content-length');
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function contentType(response: Response): string {
  return response.headers.get('content-type') || 'application/octet-stream';
}

/**
 * Create an `ObjectStore` backed by a single Aliyun OSS bucket.
 *
 * The returned methods close over one configured client. Requests are never
 * pre-signed and no signed request is reused for another method.
 */
export function createAliyunOssObjectStore(
  options: AliyunOssObjectStoreOptions
): ObjectStore {
  if (typeof options !== 'object' || options === null) {
    throw new Error('Aliyun OSS options are required');
  }
  const region = validateRegion(options.region);
  const bucket = validateBucket(options.bucket);
  const credentials = validateCredentials(options.credentials);
  const endpoint = validateEndpoint(options.endpoint ?? defaultEndpoint(region));
  const timeoutMs = validateTimeout(options.timeoutMs ?? 30_000);
  const now = options.now ?? (() => new Date());
  if (typeof now !== 'function') {
    throw new Error('Aliyun OSS now must be a function');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchImpl !== 'function') {
    throw new Error('Aliyun OSS requires a fetch implementation');
  }

  function buildUrl(
    key: string,
    query?: Record<string, string | number | undefined | null>
  ): URL {
    const url = new URL(endpoint);
    const bucketPrefix = `${bucket}.`;
    if (!url.host.startsWith(bucketPrefix)) {
      url.host = `${bucketPrefix}${url.host}`;
    }
    url.pathname = encodeOssPath(key);
    const queryString = canonicalQueryString(query);
    url.search = queryString ? `?${queryString}` : '';
    return url;
  }

  async function readArrayBuffer(response: Response, method: OssMethod): Promise<ArrayBuffer> {
    try {
      return await response.arrayBuffer();
    } catch (error) {
      throw new ObjectStoreUnavailableError(
        `Aliyun OSS ${method} response read failed (${safeErrorName(error)})`
      );
    }
  }

  async function readText(response: Response, method: OssMethod): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      throw new ObjectStoreUnavailableError(
        `Aliyun OSS ${method} response read failed (${safeErrorName(error)})`
      );
    }
  }

  async function request(
    method: OssMethod,
    key: string,
    requestOptions: RequestOptions = {},
    notFoundKey = key
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (requestOptions.contentType !== undefined) {
      headers['content-type'] = requestOptions.contentType;
    }
    if (requestOptions.cacheControl !== undefined) {
      headers['cache-control'] = requestOptions.cacheControl;
    }

    const canonicalUri = key === '' ? `/${bucket}/` : `/${bucket}/${key}`;
    let signed: SignedAliyunOssV4Request;
    try {
      signed = await signAliyunOssV4Request({
        method,
        canonicalUri,
        query: requestOptions.query,
        headers,
        credentials,
        region,
        date: now()
      });
    } catch (error) {
      throw new ObjectStoreUnavailableError(
        `Aliyun OSS ${method} signing failed (${safeErrorName(error)})`
      );
    }
    const url = buildUrl(key, requestOptions.query);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      const request = new Request(url.toString(), {
        method,
        headers: signed.headers,
        cache: 'no-store',
        redirect: 'manual',
        signal: controller.signal,
        ...(requestOptions.body !== undefined
          ? { body: arrayBufferView(requestOptions.body) }
          : {})
      });
      // The method is the same value used in the canonical request. This check
      // guards against a runtime that silently normalizes/rewrites it.
      if (request.method !== method) {
        throw new Error(`request method changed from ${method} to ${request.method}`);
      }
      response = await fetchImpl(request);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ObjectStoreUnavailableError(
          `Aliyun OSS ${method} request timed out after ${timeoutMs}ms`
        );
      }
      throw new ObjectStoreUnavailableError(
        `Aliyun OSS ${method} request failed (${safeErrorName(error)})`
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      let code: string | undefined;
      try {
        const text = await response.text();
        code = safeOssCode(/<Code>([^<]*)<\/Code>/.exec(text)?.[1]);
      } catch {
        // The status alone still produces the typed error.
      }
      if (response.status === 404 || code === 'NoSuchKey') {
        throw new ObjectNotFoundError(notFoundKey);
      }
      throw new ObjectStoreUnavailableError(
        `Aliyun OSS ${method} failed (HTTP ${response.status}${code ? ` ${code}` : ''})`
      );
    }
    return response;
  }

  async function get(key: string): Promise<StoredObject> {
    const response = await request('GET', key);
    const body = new Uint8Array(await readArrayBuffer(response, 'GET'));
    const etag = etagFrom(response.headers.get('etag'));
    return {
      body,
      contentType: contentType(response),
      ...(etag !== undefined ? { etag } : {}),
      size: body.byteLength
    };
  }

  async function stream(key: string): Promise<StreamedObject> {
    const response = await request('GET', key);
    if (!response.body) {
      throw new ObjectStoreUnavailableError('Aliyun OSS GET response had no body');
    }
    const etag = etagFrom(response.headers.get('etag'));
    const size = contentLength(response);
    return {
      body: response.body,
      contentType: contentType(response),
      ...(etag !== undefined ? { etag } : {}),
      ...(size !== undefined ? { size } : {})
    };
  }

  async function head(key: string): Promise<ObjectHead> {
    const response = await request('HEAD', key);
    // A correct HEAD has no body. If a platform or proxy supplied one anyway,
    // cancel it rather than downloading an object we do not need.
    if (response.body) {
      await response.body.cancel().catch(() => undefined);
    }
    const etag = etagFrom(response.headers.get('etag'));
    return {
      contentType: contentType(response),
      ...(etag !== undefined ? { etag } : {}),
      size: contentLength(response) ?? 0
    };
  }

  async function put(
    key: string,
    body: Uint8Array,
    putOptions: { contentType: string; cacheControl?: string }
  ): Promise<void> {
    const response = await request('PUT', key, {
      body,
      contentType: putOptions.contentType,
      ...(putOptions.cacheControl !== undefined
        ? { cacheControl: putOptions.cacheControl }
        : {})
    });
    await readArrayBuffer(response, 'PUT');
  }

  async function remove(key: string): Promise<void> {
    const response = await request('DELETE', key);
    await readArrayBuffer(response, 'DELETE');
  }

  async function list(prefix: string): Promise<ObjectListItem[]> {
    const out: ObjectListItem[] = [];
    let token: string | undefined;
    for (;;) {
      const query: Record<string, string> = {
        'list-type': '2',
        'max-keys': '1000'
      };
      if (prefix !== '') query.prefix = prefix;
      if (token !== undefined) query['continuation-token'] = token;
      const response = await request('GET', '', { query }, prefix);
      const page = parseListPage(await readText(response, 'GET'));
      out.push(...page.items);
      if (!page.truncated) break;
      const next = page.nextToken;
      if (!next || next === token) {
        throw new ObjectStoreUnavailableError(
          'Aliyun OSS list response did not advance its continuation token'
        );
      }
      token = next;
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }

  return { get, stream, head, put, delete: remove, list };
}
