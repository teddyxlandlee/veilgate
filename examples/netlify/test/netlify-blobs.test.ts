import { describe, expect, it } from 'vitest';
import type { Store } from '@netlify/blobs';
import { ObjectNotFoundError, ObjectStoreUnavailableError } from '@veilgate/core';
import { createNetlifyBlobsObjectStore } from '../src/netlify-blobs.js';

interface Entry {
  data: Uint8Array;
  metadata: Record<string, unknown>;
  etag: string;
}

function fakeStore() {
  const entries = new Map<string, Entry>();
  let fail = false;
  const assertAvailable = () => {
    if (fail) throw new Error('offline');
  };
  const store = {
    async getWithMetadata(key: string, options: { type?: string }) {
      assertAvailable();
      const entry = entries.get(key);
      if (!entry) return null;
      const data =
        options.type === 'arrayBuffer'
          ? entry.data.slice().buffer
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(entry.data.slice());
                controller.close();
              }
            });
      return { data, metadata: entry.metadata, etag: entry.etag };
    },
    async getMetadata(key: string) {
      assertAvailable();
      const entry = entries.get(key);
      return entry ? { metadata: entry.metadata, etag: entry.etag } : null;
    },
    async set(key: string, data: ArrayBuffer, options?: { metadata?: Record<string, unknown> }) {
      assertAvailable();
      entries.set(key, {
        data: new Uint8Array(data).slice(),
        metadata: options?.metadata ?? {},
        etag: `"etag-${entries.size + 1}"`
      });
      return { modified: true };
    },
    async delete(key: string) {
      assertAvailable();
      entries.delete(key);
    },
    async list(options?: { prefix?: string }) {
      assertAvailable();
      const prefix = options?.prefix ?? '';
      return {
        blobs: [...entries.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => ({ key, etag: entry.etag })),
        directories: []
      };
    },
    setFailure(value: boolean) {
      fail = value;
    }
  };
  return store;
}

describe('Netlify Blobs ObjectStore adapter', () => {
  it('round-trips objects and preserves content type and size', async () => {
    const fake = fakeStore();
    const store = createNetlifyBlobsObjectStore(fake as unknown as Store);

    await store.put('site/hello.txt', new TextEncoder().encode('hello'), {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: 'private, no-cache'
    });

    const object = await store.get('site/hello.txt');
    expect(new TextDecoder().decode(object.body)).toBe('hello');
    expect(object.contentType).toBe('text/plain; charset=utf-8');
    expect(object.size).toBe(5);

    const head = await store.head('site/hello.txt');
    expect(head).toMatchObject({
      contentType: 'text/plain; charset=utf-8',
      size: 5
    });

    const streamed = await store.stream('site/hello.txt');
    const reader = streamed.body.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toBe('hello');

    const listed = await store.list('site/');
    expect(listed.map((entry) => entry.key)).toEqual(['site/hello.txt']);

    await store.delete('site/hello.txt');
    await expect(store.get('site/hello.txt')).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it('maps transport failures to ObjectStoreUnavailableError', async () => {
    const fake = fakeStore();
    const store = createNetlifyBlobsObjectStore(fake as unknown as Store);
    fake.setFailure(true);
    await expect(store.get('missing')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
  });
});
