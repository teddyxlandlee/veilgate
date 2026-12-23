/**
 * Cloudflare R2 binding adapter implementing the Veilgate ObjectStore port.
 *
 * It maps R2's null-on-missing and binding exceptions to the port's typed
 * errors. Vendor pagination cursors are resolved inside `list()`; callers never
 * see them. This is the baseline production adapter, but the core never imports
 * it.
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

export interface R2HttpMetadataLike {
  contentType?: string;
  cacheControl?: string;
  [key: string]: unknown;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  etag: string;
  uploaded?: Date;
  httpMetadata?: R2HttpMetadataLike;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListResultLike {
  objects: R2ObjectLike[];
  truncated?: boolean;
  cursor?: string;
  nextToken?: string;
  delimitedPrefixes?: string[];
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string,
    options?: {
      httpMetadata?: R2HttpMetadataLike;
      customMetadata?: Record<string, string>;
    }
  ): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
    include?: readonly string[];
  }): Promise<R2ListResultLike>;
}

function unavailable(error: unknown): ObjectStoreUnavailableError {
  const message = error instanceof Error && error.message ? error.message.slice(0, 200) : undefined;
  return new ObjectStoreUnavailableError(message);
}

function metadata(object: R2ObjectLike): { contentType: string; etag?: string; size: number } {
  return {
    contentType:
      object.httpMetadata?.contentType ??
      object.customMetadata?.contentType ??
      'application/octet-stream',
    etag: object.etag,
    size: object.size
  };
}

export function createR2ObjectStore(bucket: R2BucketLike): ObjectStore {
  return {
    async get(key): Promise<StoredObject> {
      let object: R2ObjectBodyLike | null;
      try {
        object = await bucket.get(key);
      } catch (error) {
        throw unavailable(error);
      }
      if (!object) throw new ObjectNotFoundError(key);
      let arrayBuffer: ArrayBuffer;
      try {
        arrayBuffer = await object.arrayBuffer();
      } catch (error) {
        throw unavailable(error);
      }
      const meta = metadata(object);
      return {
        body: new Uint8Array(arrayBuffer),
        contentType: meta.contentType,
        ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
        size: meta.size
      };
    },

    async stream(key): Promise<StreamedObject> {
      let object: R2ObjectBodyLike | null;
      try {
        object = await bucket.get(key);
      } catch (error) {
        throw unavailable(error);
      }
      if (!object) throw new ObjectNotFoundError(key);
      const meta = metadata(object);
      if (object.body) {
        return {
          body: object.body,
          contentType: meta.contentType,
          ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
          size: meta.size
        };
      }
      // A binding that only exposes an object body through arrayBuffer().
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await object.arrayBuffer());
      } catch (error) {
        throw unavailable(error);
      }
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          }
        }),
        contentType: meta.contentType,
        ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
        size: bytes.byteLength
      };
    },

    async head(key): Promise<ObjectHead> {
      let object: R2ObjectLike | null;
      try {
        object = await bucket.head(key);
      } catch (error) {
        throw unavailable(error);
      }
      if (!object) throw new ObjectNotFoundError(key);
      const meta = metadata(object);
      return {
        contentType: meta.contentType,
        ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
        size: meta.size
      };
    },

    async put(key, body, options): Promise<void> {
      try {
        await bucket.put(key, arrayBufferView(body), {
          httpMetadata: {
            contentType: options.contentType,
            ...(options.cacheControl !== undefined ? { cacheControl: options.cacheControl } : {})
          }
        });
      } catch (error) {
        throw unavailable(error);
      }
    },

    async delete(key): Promise<void> {
      try {
        await bucket.delete(key);
      } catch (error) {
        throw unavailable(error);
      }
    },

    async list(prefix): Promise<ObjectListItem[]> {
      const out: ObjectListItem[] = [];
      let cursor: string | undefined;
      for (;;) {
        let page: R2ListResultLike;
        try {
          page = await bucket.list({
            prefix,
            ...(cursor !== undefined ? { cursor } : {})
          });
        } catch (error) {
          throw unavailable(error);
        }
        for (const object of page.objects) {
          out.push({
            key: object.key,
            size: object.size,
            ...(object.etag !== undefined ? { etag: object.etag } : {}),
            ...(object.uploaded instanceof Date
              ? { lastModified: object.uploaded.toISOString() }
              : {})
          });
        }
        if (!page.truncated) break;
        const next = page.cursor ?? page.nextToken;
        if (!next || next === cursor) {
          // Never loop forever on a malformed/terminal page.
          throw new ObjectStoreUnavailableError('R2 list cursor did not advance');
        }
        cursor = next;
      }
      out.sort((a, b) => a.key.localeCompare(b.key));
      return out;
    }
  };
}
