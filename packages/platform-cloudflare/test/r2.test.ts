import { describe, expect, it } from 'vitest';
import {
  ObjectNotFoundError,
  ObjectStoreUnavailableError,
  makeAuthReader,
  makeResourceReader
} from '@veilgate/core';
import {
  createR2ObjectStore,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
  type R2ObjectLike
} from '@veilgate/platform-cloudflare';

interface Entry {
  body: Uint8Array;
  contentType: string;
  etag: string;
  uploaded: Date;
}

class FakeR2Bucket implements R2BucketLike {
  readonly entries = new Map<string, Entry>();
  fail = false;
  pageSize = 1000;
  private cursorCounter = 0;

  private assertOk(): void {
    if (this.fail) throw new Error('binding unavailable');
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<unknown> {
    this.assertOk();
    let bytes: Uint8Array;
    if (typeof value === 'string') bytes = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    const etag = `etag-${this.entries.size + 1}`;
    this.entries.set(key, {
      body: bytes.slice(),
      contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
      etag,
      uploaded: new Date('2026-01-01T00:00:00.000Z')
    });
    return { key, etag };
  }

  private object(key: string, entry: Entry): R2ObjectLike {
    return {
      key,
      size: entry.body.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      httpMetadata: { contentType: entry.contentType }
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    this.assertOk();
    const entry = this.entries.get(key);
    return entry ? this.object(key, entry) : null;
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    this.assertOk();
    const entry = this.entries.get(key);
    if (!entry) return null;
    const meta = this.object(key, entry);
    const bytes = entry.body;
    return {
      ...meta,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice());
          controller.close();
        }
      }),
      async arrayBuffer() {
        return bytes.slice().buffer;
      }
    };
  }

  async delete(key: string | string[]): Promise<void> {
    this.assertOk();
    for (const item of typeof key === 'string' ? [key] : key) this.entries.delete(item);
  }

  async list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<R2ListResultLike> {
    this.assertOk();
    const all = [...this.entries.keys()]
      .filter((key) => key.startsWith(options?.prefix ?? ''))
      .sort();
    const offset = options?.cursor ? Number(options.cursor) : 0;
    const page = all.slice(offset, offset + this.pageSize);
    const truncated = offset + this.pageSize < all.length;
    return {
      objects: page.flatMap((key) => {
        const entry = this.entries.get(key)!;
        return [this.object(key, entry)];
      }),
      ...(truncated ? { truncated: true, cursor: String(offset + this.pageSize) } : {})
    };
  }
}

describe('Cloudflare R2 ObjectStore adapter', () => {
  it('round-trips objects and maps metadata', async () => {
    const bucket = new FakeR2Bucket();
    const store = createR2ObjectStore(bucket);
    await store.put('files/a.txt', new TextEncoder().encode('hello'), {
      contentType: 'text/plain; charset=utf-8'
    });
    const got = await store.get('files/a.txt');
    expect(new TextDecoder().decode(got.body)).toBe('hello');
    expect(got.contentType).toBe('text/plain; charset=utf-8');
    expect(got.size).toBe(5);
    expect(got.etag).toBe('etag-1');
    const head = await store.head('files/a.txt');
    expect(head).toMatchObject({ size: 5, etag: 'etag-1', contentType: 'text/plain; charset=utf-8' });
    const streamed = await store.stream('files/a.txt');
    expect(await new Response(streamed.body).text()).toBe('hello');
    await store.delete('files/a.txt');
    await expect(store.get('files/a.txt')).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it('lists all pages, hiding the vendor cursor', async () => {
    const bucket = new FakeR2Bucket();
    bucket.pageSize = 2;
    const store = createR2ObjectStore(bucket);
    for (const key of ['files/d', 'files/b', 'files/a', 'files/c', 'other/z']) {
      await store.put(key, new TextEncoder().encode(key), { contentType: 'text/plain' });
    }
    const listed = await store.list('files/');
    expect(listed.map((entry) => entry.key)).toEqual([
      'files/a',
      'files/b',
      'files/c',
      'files/d'
    ]);
    expect(listed[0]?.lastModified).toBe('2026-01-01T00:00:00.000Z');
  });

  it('maps binding failures to ObjectStoreUnavailableError', async () => {
    const bucket = new FakeR2Bucket();
    const store = createR2ObjectStore(bucket);
    await store.put('files/a', new Uint8Array([1]), { contentType: 'application/octet-stream' });
    bucket.fail = true;
    await expect(store.get('files/a')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(store.head('files/a')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(
      store.put('files/b', new Uint8Array([1]), { contentType: 'text/plain' })
    ).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(store.list('files/')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
  });

  it('composes with the core key-space guards', async () => {
    const bucket = new FakeR2Bucket();
    const store = createR2ObjectStore(bucket);
    await store.put('_auth/revoked.json', new TextEncoder().encode('[]'), {
      contentType: 'application/json'
    });
    await store.put('files/a', new TextEncoder().encode('a'), { contentType: 'text/plain' });
    await expect(makeResourceReader(store).get('_auth/revoked.json')).rejects.toThrow();
    await expect(makeAuthReader(store).get('files/a')).rejects.toThrow();
    expect(await new TextDecoder().decode((await makeAuthReader(store).get('_auth/revoked.json')).body)).toBe('[]');
  });
});
