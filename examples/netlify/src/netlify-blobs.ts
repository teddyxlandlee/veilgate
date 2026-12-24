/**
 * ObjectStore adapter backed by Netlify Blobs.
 *
 * Veilgate's storage ports are deliberately small: the auth subsystem uses
 * them for `_auth/revoked.json` and one-time login codes, while resource
 * modules can read any non-`_auth` key. Netlify Blobs supplies the durable
 * storage that Edge Function instances do not otherwise have.
 */

import type { Store } from '@netlify/blobs';
import {
  ObjectNotFoundError,
  ObjectStoreUnavailableError,
  type ObjectHead,
  type ObjectListItem,
  type ObjectStore,
  type StoredObject,
  type StreamedObject
} from '@veilgate/core';

function unavailable(error: unknown): ObjectStoreUnavailableError {
  const reason = error instanceof Error && error.name ? error.name : 'unknown';
  return new ObjectStoreUnavailableError(`Netlify Blobs unavailable (${reason})`);
}

function metadataString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function metadataNumber(metadata: Record<string, unknown>, key: string): number | undefined {
  const value = metadata[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Turn a `Store` from `getStore()` / `getDeployStore()` into a Veilgate
 * ObjectStore. The store handle is reused for all operations, so module-level
 * caching in the caller is enough to avoid re-creating clients per request.
 */
export function createNetlifyBlobsObjectStore(store: Store): ObjectStore {
  async function readEntry(key: string) {
    try {
      return await store.getWithMetadata(key, {
        type: 'arrayBuffer',
        consistency: 'strong'
      });
    } catch (error) {
      throw unavailable(error);
    }
  }

  async function get(key: string): Promise<StoredObject> {
    const entry = await readEntry(key);
    if (entry === null) throw new ObjectNotFoundError(key);
    const body = new Uint8Array(entry.data);
    const contentType =
      metadataString(entry.metadata, 'contentType') ?? 'application/octet-stream';
    const size = metadataNumber(entry.metadata, 'size') ?? body.byteLength;
    return {
      body,
      contentType,
      ...(entry.etag ? { etag: entry.etag } : {}),
      size
    };
  }

  async function stream(key: string): Promise<StreamedObject> {
    let entry;
    try {
      entry = await store.getWithMetadata(key, {
        type: 'stream',
        consistency: 'strong'
      });
    } catch (error) {
      throw unavailable(error);
    }
    if (entry === null) throw new ObjectNotFoundError(key);
    const contentType =
      metadataString(entry.metadata, 'contentType') ?? 'application/octet-stream';
    const size = metadataNumber(entry.metadata, 'size');
    return {
      body: entry.data as ReadableStream<Uint8Array>,
      contentType,
      ...(entry.etag ? { etag: entry.etag } : {}),
      ...(size !== undefined ? { size } : {})
    };
  }

  async function head(key: string): Promise<ObjectHead> {
    let entry;
    try {
      entry = await store.getMetadata(key, { consistency: 'strong' });
    } catch (error) {
      throw unavailable(error);
    }
    if (entry === null) throw new ObjectNotFoundError(key);
    const contentType =
      metadataString(entry.metadata, 'contentType') ?? 'application/octet-stream';
    return {
      contentType,
      ...(entry.etag ? { etag: entry.etag } : {}),
      size: metadataNumber(entry.metadata, 'size') ?? 0
    };
  }

  async function put(
    key: string,
    body: Uint8Array,
    options: { contentType: string; cacheControl?: string }
  ): Promise<void> {
    const copy = body.slice();
    try {
      await store.set(key, copy.buffer, {
        metadata: {
          contentType: options.contentType,
          size: copy.byteLength,
          ...(options.cacheControl !== undefined
            ? { cacheControl: options.cacheControl }
            : {})
        }
      });
    } catch (error) {
      throw unavailable(error);
    }
  }

  async function remove(key: string): Promise<void> {
    try {
      await store.delete(key);
    } catch (error) {
      throw unavailable(error);
    }
  }

  async function list(prefix: string): Promise<ObjectListItem[]> {
    let result;
    try {
      result = await store.list({ prefix });
    } catch (error) {
      throw unavailable(error);
    }
    return result.blobs
      .filter((blob) => blob.key.startsWith(prefix))
      .map((blob) => ({
        key: blob.key,
        size: 0,
        ...(blob.etag ? { etag: blob.etag } : {})
      }));
  }

  return { get, stream, head, put, delete: remove, list };
}
