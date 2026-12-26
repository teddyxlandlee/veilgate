import { describe, expect, it } from 'vitest';
import {
  ObjectNotFoundError,
  ObjectStoreUnavailableError
} from '@veilgate/core';
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';
import { createFakeOss, type FakeOss } from './fake-oss.js';

const CREDENTIALS = {
  accessKeyId: 'test-key-id',
  accessKeySecret: 'test-key-secret'
};
const FIXED_DATE = new Date('2026-09-24T10:30:00Z');
const BUCKET = 'test-bucket';
const REGION = 'oss-cn-hangzhou';

interface SetupOptions {
  listPageSize?: number;
  credentials?: typeof CREDENTIALS & { securityToken?: string };
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function setup(options: SetupOptions = {}): {
  fake: FakeOss;
  store: ReturnType<typeof createAliyunOssObjectStore>;
} {
  const credentials = options.credentials ?? CREDENTIALS;
  const fake = createFakeOss({
    bucket: BUCKET,
    region: REGION,
    credentials,
    ...(options.listPageSize !== undefined ? { listPageSize: options.listPageSize } : {})
  });
  const store = createAliyunOssObjectStore({
    region: REGION,
    bucket: BUCKET,
    credentials,
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    fetchImpl: options.fetchImpl ?? fake.fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    now: () => FIXED_DATE
  });
  return { fake, store };
}

function lastRequest(fake: FakeOss) {
  return fake.requests[fake.requests.length - 1];
}

describe('Aliyun OSS ObjectStore adapter', () => {
  it('round-trips put/get/head/stream/delete and passes cacheControl through', async () => {
    const { fake, store } = setup();
    const body = new TextEncoder().encode('hello 世界');

    await store.put('cases/a.txt', body, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: 'private, max-age=60'
    });
    const put = lastRequest(fake);
    expect(put?.method).toBe('PUT');
    expect(put?.headers['x-oss-content-sha256']).toBe('UNSIGNED-PAYLOAD');
    expect(put?.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(put?.headers['cache-control']).toBe('private, max-age=60');
    expect(put?.cache).toBe('no-store');
    expect(put?.redirect).toBe('manual');
    expect(fake.objects.get('cases/a.txt')?.cacheControl).toBe('private, max-age=60');

    const got = await store.get('cases/a.txt');
    expect(new TextDecoder().decode(got.body)).toBe('hello 世界');
    expect(got.contentType).toBe('text/plain; charset=utf-8');
    expect(got.size).toBe(body.byteLength);
    expect(got.etag).toBeTruthy();

    const head = await store.head('cases/a.txt');
    expect(head.contentType).toBe('text/plain; charset=utf-8');
    expect(head.size).toBe(body.byteLength);
    expect(head.etag).toBe(got.etag);

    const streamed = await store.stream('cases/a.txt');
    expect(streamed.contentType).toBe('text/plain; charset=utf-8');
    expect(streamed.size).toBe(body.byteLength);
    expect(await new Response(streamed.body).text()).toBe('hello 世界');

    expect(fake.requests.map((request) => request.method)).toEqual([
      'PUT',
      'GET',
      'HEAD',
      'GET'
    ]);
    expect(fake.signatureFailures).toBe(0);

    await store.delete('cases/a.txt');
    expect(lastRequest(fake)?.method).toBe('DELETE');
    await expect(store.get('cases/a.txt')).rejects.toBeInstanceOf(ObjectNotFoundError);
    expect(fake.signatureFailures).toBe(0);
  });

  it('follows ListObjectsV2 continuation tokens and filters by prefix', async () => {
    const { fake, store } = setup({ listPageSize: 2 });
    const keys = [
      'cases/a/4.txt',
      'cases/a/2.txt',
      'cases/a/1.txt',
      'cases/a/3.txt',
      'cases/a/5.txt',
      'cases/b/1.txt'
    ];
    for (const key of keys) fake.seed(key, key, { contentType: 'text/plain' });

    const listed = await store.list('cases/a/');
    expect(listed.map((entry) => entry.key)).toEqual([
      'cases/a/1.txt',
      'cases/a/2.txt',
      'cases/a/3.txt',
      'cases/a/4.txt',
      'cases/a/5.txt'
    ]);
    expect(listed.every((entry) => entry.key.startsWith('cases/a/'))).toBe(true);
    expect(listed[0]?.size).toBeGreaterThan(0);
    expect(listed[0]?.etag).toBeTruthy();

    const listRequests = fake.requests.filter(
      (request) =>
        request.method === 'GET' &&
        new URL(request.url).searchParams.get('list-type') === '2'
    );
    expect(listRequests).toHaveLength(3);
    expect(new URL(listRequests[0]?.url as string).searchParams.get('prefix')).toBe(
      'cases/a/'
    );
    expect(new URL(listRequests[0]?.url as string).searchParams.get('max-keys')).toBe(
      '1000'
    );
    expect(
      new URL(listRequests[1]?.url as string).searchParams.get('continuation-token')
    ).toBe('2');
    expect(fake.signatureFailures).toBe(0);

    fake.seed('cases/a b/x.txt', 'x');
    const spaced = await store.list('cases/a b/');
    expect(spaced.map((entry) => entry.key)).toEqual(['cases/a b/x.txt']);
    expect(fake.signatureFailures).toBe(0);
  });

  it('uses virtual-hosted addressing and supports endpoint overrides without double-bucketing', async () => {
    const defaultSetup = setup();
    defaultSetup.fake.seed('cases/a.txt', 'body');
    await defaultSetup.store.get('cases/a.txt');
    const defaultUrl = new URL(lastRequest(defaultSetup.fake)?.url as string);
    expect(defaultUrl.host).toBe('test-bucket.oss-cn-hangzhou.aliyuncs.com');
    expect(defaultUrl.pathname).toBe('/cases/a.txt');

    const accelerated = setup({ endpoint: 'https://oss-accelerate.aliyuncs.com' });
    accelerated.fake.seed('cases/a.txt', 'body');
    await accelerated.store.get('cases/a.txt');
    expect(new URL(lastRequest(accelerated.fake)?.url as string).host).toBe(
      'test-bucket.oss-accelerate.aliyuncs.com'
    );
    expect(accelerated.fake.signatureFailures).toBe(0);

    const alreadyNamesBucket = setup({
      endpoint: 'https://test-bucket.oss-cn-hangzhou.aliyuncs.com'
    });
    alreadyNamesBucket.fake.seed('cases/a.txt', 'body');
    await alreadyNamesBucket.store.get('cases/a.txt');
    expect(new URL(lastRequest(alreadyNamesBucket.fake)?.url as string).host).toBe(
      'test-bucket.oss-cn-hangzhou.aliyuncs.com'
    );
  });

  it('signs GET and HEAD separately with the same method that is sent', async () => {
    const { fake, store } = setup();
    fake.seed('cases/a.txt', 'body');
    await store.head('cases/a.txt');
    await store.get('cases/a.txt');

    const head = fake.requests.find((request) => request.method === 'HEAD');
    const get = fake.requests.find((request) => request.method === 'GET');
    expect(head?.headers.authorization).toBeTruthy();
    expect(get?.headers.authorization).toBeTruthy();
    expect(head?.headers.authorization).not.toBe(get?.headers.authorization);
    expect(fake.signatureFailures).toBe(0);
  });

  it('opts out of platform caching so a GET-to-HEAD rewrite cannot reach OSS', async () => {
    const fake = createFakeOss({
      bucket: BUCKET,
      region: REGION,
      credentials: CREDENTIALS
    });
    const seen: Request[] = [];
    const platformFetch: typeof fetch = async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      seen.push(request);
      let method = request.method;
      // Model a platform cache that shares GET and HEAD entries. The adapter
      // must prevent this by asking for `no-store`.
      if (request.cache !== 'no-store') {
        if (method === 'GET') method = 'HEAD';
        else if (method === 'HEAD') method = 'GET';
      }
      if (method !== request.method) {
        return fake.fetch(
          new Request(request.url, {
            method,
            headers: request.headers,
            cache: 'no-store',
            redirect: request.redirect,
            signal: request.signal
          })
        );
      }
      return fake.fetch(request);
    };
    const store = createAliyunOssObjectStore({
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetchImpl: platformFetch,
      now: () => FIXED_DATE
    });
    fake.seed('cases/a.txt', 'body');

    const got = await store.get('cases/a.txt');
    expect(new TextDecoder().decode(got.body)).toBe('body');
    const head = await store.head('cases/a.txt');
    expect(head.size).toBe(4);

    expect(seen.map((request) => request.method)).toEqual(['GET', 'HEAD']);
    expect(seen.every((request) => request.cache === 'no-store')).toBe(true);
    expect(fake.signatureFailures).toBe(0);
  });

  it('sends and signs the STS security token when configured', async () => {
    const credentials = { ...CREDENTIALS, securityToken: 'sts-token' };
    const { fake, store } = setup({ credentials });
    fake.seed('cases/a.txt', 'body');
    await store.get('cases/a.txt');
    expect(lastRequest(fake)?.headers['x-oss-security-token']).toBe('sts-token');
    expect(fake.signatureFailures).toBe(0);
  });

  it('normalizes 404/NoSuchKey and other failures without leaking credentials', async () => {
    const { store } = setup();
    await expect(store.get('missing')).rejects.toMatchObject({
      name: 'ObjectNotFoundError',
      key: 'missing'
    });
    await expect(store.head('missing')).rejects.toBeInstanceOf(ObjectNotFoundError);

    const accessDenied = createAliyunOssObjectStore({
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetchImpl: async () =>
        new Response(
          '<Error><Code>AccessDenied</Code><Message>secret test-key-secret body</Message></Error>',
          { status: 403, headers: { 'content-type': 'application/xml' } }
        )
    });
    const denied = await accessDenied.get('private-key').catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(ObjectStoreUnavailableError);
    expect((denied as Error).message).toContain('403');
    expect((denied as Error).message).toContain('AccessDenied');
    expect((denied as Error).message).not.toContain('test-key-secret');
    expect((denied as Error).message).not.toContain('secret');

    const noSuchKey = createAliyunOssObjectStore({
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetchImpl: async () =>
        new Response('<Error><Code>NoSuchKey</Code></Error>', {
          status: 400,
          headers: { 'content-type': 'application/xml' }
        })
    });
    await expect(noSuchKey.get('missing')).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it('reports timeouts as unavailable', async () => {
    const slowFetch: typeof fetch = (input) => {
      const signal = input instanceof Request ? input.signal : undefined;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true }
        );
      });
    };
    const store = createAliyunOssObjectStore({
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetchImpl: slowFetch,
      timeoutMs: 20,
      now: () => FIXED_DATE
    });
    const error = await store.get('cases/a.txt').catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ObjectStoreUnavailableError);
    expect((error as Error).message).toMatch(/timed out after 20ms/);
  });

  it('wraps a response-body read failure as unavailable', async () => {
    const store = createAliyunOssObjectStore({
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS,
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error('body read failed'));
            }
          }),
          { status: 200 }
        ),
      now: () => FIXED_DATE
    });
    const error = await store.get('cases/a.txt').catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ObjectStoreUnavailableError);
    expect((error as Error).message).toMatch(/response read failed/);
    expect((error as Error).message).not.toContain('body read failed');
  });

  it('validates region, bucket, endpoint, and credentials at construction', () => {
    const base = {
      region: REGION,
      bucket: BUCKET,
      credentials: CREDENTIALS
    };
    expect(() => createAliyunOssObjectStore({ ...base, region: 'oss-accelerate' })).toThrow(
      /accelerate/
    );
    expect(() => createAliyunOssObjectStore({ ...base, bucket: 'Bad_Bucket' })).toThrow();
    expect(() =>
      createAliyunOssObjectStore({ ...base, endpoint: 'http://oss-cn-hangzhou.aliyuncs.com' })
    ).toThrow(/https/);
    expect(() =>
      createAliyunOssObjectStore({
        ...base,
        credentials: { accessKeyId: '', accessKeySecret: 'secret' }
      })
    ).toThrow(/accessKeyId/);
  });
});
