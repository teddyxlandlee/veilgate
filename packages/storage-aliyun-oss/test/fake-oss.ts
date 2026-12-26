/**
 * A small in-memory OSS used by the adapter contract tests.
 *
 * It verifies the V4 signature using the method/path/query it actually
 * received, so a request signed for GET but sent as HEAD is rejected with the
 * same SignatureDoesNotMatch shape OSS uses.
 */

import { sha256Hex } from '@veilgate/core';
import {
  signAliyunOssV4Request,
  type AliyunOssCredentials
} from '../src/sign.js';

export interface FakeOssObject {
  body: Uint8Array;
  contentType: string;
  cacheControl?: string;
  etag: string;
}

export interface CapturedOssRequest {
  method: string;
  url: string;
  cache: RequestCache;
  redirect: RequestRedirect;
  headers: Record<string, string>;
}

export interface FakeOss {
  fetch: typeof fetch;
  objects: Map<string, FakeOssObject>;
  requests: CapturedOssRequest[];
  signatureFailures: number;
  seed(key: string, body: Uint8Array | string, options?: { contentType?: string }): void;
}

export interface FakeOssOptions {
  bucket: string;
  region: string;
  credentials: AliyunOssCredentials;
  /** Force multiple ListObjectsV2 pages even though the adapter asks for 1000. */
  listPageSize?: number;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseOssDate(value: string): Date | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  return new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second)
    )
  );
}

function decodeKey(pathname: string): string {
  if (pathname === '/') return '';
  try {
    return decodeURIComponent(pathname.slice(1));
  } catch {
    return pathname.slice(1);
  }
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code>` +
      `<Message>${xmlEscape(message)}</Message></Error>`,
    { status, headers: { 'content-type': 'application/xml' } }
  );
}

function objectResponse(object: FakeOssObject, method: string): Response {
  const headers = new Headers({
    'content-type': object.contentType,
    etag: `"${object.etag}"`,
    'content-length': String(object.body.byteLength),
    ...(object.cacheControl ? { 'cache-control': object.cacheControl } : {})
  });
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(object.body, { status: 200, headers });
}

function listResponse(
  objects: Map<string, FakeOssObject>,
  prefix: string,
  token: string | undefined,
  pageSize: number
): Response {
  const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  const offset = token === undefined ? 0 : Number(token);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return errorResponse(400, 'InvalidArgument', 'invalid continuation token');
  }
  const page = keys.slice(offset, offset + pageSize);
  const next = offset + pageSize < keys.length ? String(offset + pageSize) : undefined;
  const contents = page
    .map((key) => {
      const object = objects.get(key) as FakeOssObject;
      return (
        '<Contents>' +
        `<Key>${xmlEscape(key)}</Key>` +
        '<LastModified>2026-01-01T00:00:00.000Z</LastModified>' +
        `<ETag>&quot;${xmlEscape(object.etag)}&quot;</ETag>` +
        `<Size>${object.body.byteLength}</Size>` +
        '</Contents>'
      );
    })
    .join('');
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<ListBucketResult>' +
    `<Prefix>${xmlEscape(prefix)}</Prefix>` +
    `<IsTruncated>${next !== undefined}</IsTruncated>` +
    (next !== undefined ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
    contents +
    '</ListBucketResult>';
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
}

export function createFakeOss(options: FakeOssOptions): FakeOss {
  const objects = new Map<string, FakeOssObject>();
  const requests: CapturedOssRequest[] = [];
  let signatureFailures = 0;
  let sequence = 0;
  const pageSize = options.listPageSize ?? 1000;

  const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
    if (!(input instanceof Request)) {
      return errorResponse(500, 'InternalError', 'fake OSS expects a Request');
    }
    const request = input;
    const headers = Object.fromEntries(request.headers.entries());
    requests.push({
      method: request.method,
      url: request.url,
      cache: request.cache,
      redirect: request.redirect,
      headers
    });

    const url = new URL(request.url);
    const authorization = request.headers.get('authorization') ?? '';
    const date = parseOssDate(request.headers.get('x-oss-date') ?? '');
    if (!date || !authorization) {
      signatureFailures += 1;
      return errorResponse(403, 'SignatureDoesNotMatch', 'missing signature material');
    }

    const key = decodeKey(url.pathname);
    const canonicalUri = key === '' ? `/${options.bucket}/` : `/${options.bucket}/${key}`;
    const query = Object.fromEntries(url.searchParams.entries());
    let expected;
    try {
      expected = await signAliyunOssV4Request({
        method: request.method,
        canonicalUri,
        query,
        headers,
        credentials: options.credentials,
        region: options.region,
        date
      });
    } catch {
      signatureFailures += 1;
      return errorResponse(403, 'SignatureDoesNotMatch', 'signature verification failed');
    }
    if (expected.headers.authorization !== authorization) {
      signatureFailures += 1;
      return errorResponse(
        403,
        'SignatureDoesNotMatch',
        'The request signature we calculated does not match the signature you provided'
      );
    }

    if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
      return listResponse(
        objects,
        url.searchParams.get('prefix') ?? '',
        url.searchParams.get('continuation-token') ?? undefined,
        pageSize
      );
    }

    if (request.method === 'GET') {
      const object = objects.get(key);
      if (!object) return errorResponse(404, 'NoSuchKey', 'The specified key does not exist.');
      return objectResponse(object, 'GET');
    }
    if (request.method === 'HEAD') {
      const object = objects.get(key);
      if (!object) return errorResponse(404, 'NoSuchKey', 'The specified key does not exist.');
      return objectResponse(object, 'HEAD');
    }
    if (request.method === 'PUT') {
      const body = new Uint8Array(await request.arrayBuffer());
      sequence += 1;
      const etag = (await sha256Hex(body)).slice(0, 32);
      objects.set(key, {
        body,
        contentType: request.headers.get('content-type') ?? 'application/octet-stream',
        ...(request.headers.get('cache-control')
          ? { cacheControl: request.headers.get('cache-control') as string }
          : {}),
        etag
      });
      return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
    }
    if (request.method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return errorResponse(405, 'MethodNotAllowed', `unsupported method ${request.method}`);
  };

  return {
    fetch: fetchImpl as typeof fetch,
    objects,
    requests,
    get signatureFailures() {
      return signatureFailures;
    },
    seed(key, body, seedOptions = {}) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body.slice();
      objects.set(key, {
        body: bytes,
        contentType: seedOptions.contentType ?? 'application/octet-stream',
        etag: `seed-${sequence++}`
      });
    }
  };
}
