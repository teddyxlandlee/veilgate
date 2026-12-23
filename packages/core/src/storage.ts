/**
 * Storage ports, typed errors, key-space guards, and an in-memory adapter.
 *
 * The guards are an application-layer invariant, not an IAM boundary: a
 * compromised runtime can still hold the underlying reader. High-assurance
 * deployments should also use separate buckets/credentials for `_auth/` state
 * and resources.
 */

import { arrayBufferView, bytesToHex, utf8Encode } from './bytes.js';

export interface StoredObject {
  body: Uint8Array;
  contentType: string;
  etag?: string;
  size: number;
}

export interface StreamedObject {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  etag?: string;
  size?: number;
}

export interface ObjectHead {
  contentType: string;
  etag?: string;
  size: number;
}

export interface ObjectListItem {
  key: string;
  size: number;
  etag?: string;
  lastModified?: string;
}

export interface ObjectReader {
  get(key: string): Promise<StoredObject>;
  stream(key: string): Promise<StreamedObject>;
  head(key: string): Promise<ObjectHead>;
}

export interface ObjectWriter {
  put(
    key: string,
    body: Uint8Array,
    options: { contentType: string; cacheControl?: string }
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<ObjectListItem[]>;
}

export interface ObjectStore extends ObjectReader, ObjectWriter {}

export class ObjectNotFoundError extends Error {
  readonly key: string;
  constructor(key: string, message = 'object not found') {
    super(message);
    this.name = 'ObjectNotFoundError';
    this.key = key;
  }
}

export class ObjectStoreUnavailableError extends Error {
  constructor(message = 'object store unavailable') {
    super(message);
    this.name = 'ObjectStoreUnavailableError';
  }
}

export class ReservedKeyError extends Error {
  readonly key: string;
  constructor(key: string, message = 'key is outside its reserved namespace') {
    super(message);
    this.name = 'ReservedKeyError';
    this.key = key;
  }
}

export const AUTH_PREFIX = '_auth/';

const MAX_KEY_LENGTH = 2048;

function hasForbiddenCharacters(value: string): boolean {
  return value.includes('\\') || value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Validate a logical object key. Keys are not URL paths: absolute paths,
 * backslashes, NUL/control characters, empty segments and dot segments are
 * rejected outright so `x/../_auth/y` cannot traverse namespaces.
 */
export function assertSafeKey(key: string): string[] {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new ReservedKeyError(String(key), 'key must be a non-empty bounded string');
  }
  if (key.startsWith('/') || hasForbiddenCharacters(key)) {
    throw new ReservedKeyError(key, 'key must not be absolute or contain forbidden characters');
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ReservedKeyError(key, 'key contains an empty or dot segment');
    }
  }
  return segments;
}

/** Prefixes used by `list`. A trailing slash is allowed; a bare `_auth` is not. */
export function assertSafePrefix(prefix: string): string[] {
  if (typeof prefix !== 'string' || prefix.length === 0 || prefix.length > MAX_KEY_LENGTH) {
    throw new ReservedKeyError(String(prefix), 'prefix must be a non-empty bounded string');
  }
  if (prefix.startsWith('/') || hasForbiddenCharacters(prefix)) {
    throw new ReservedKeyError(prefix, 'prefix must not be absolute or contain forbidden characters');
  }
  const parts = prefix.split('/');
  if (parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0) throw new ReservedKeyError(prefix, 'prefix must not be the root');
  for (const segment of parts) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ReservedKeyError(prefix, 'prefix contains an empty or dot segment');
    }
  }
  return parts;
}

/**
 * Resource keys may never enter the top-level reserved auth segment. Reject
 * case variants too: a case-insensitive backend must not let `_AUTH/` collide
 * with `_auth/`.
 */
export function assertResourceKey(key: string): string[] {
  const segments = assertSafeKey(key);
  if (segments[0]?.toLowerCase() === '_auth') {
    throw new ReservedKeyError(key, 'resource key must not start with the reserved _auth segment');
  }
  return segments;
}

/** Auth keys must be under the exact, case-sensitive `_auth/` prefix. */
export function assertAuthKey(key: string): string[] {
  if (!key.startsWith(AUTH_PREFIX)) {
    throw new ReservedKeyError(key, 'auth key must start with the reserved _auth/ prefix');
  }
  const segments = assertSafeKey(key);
  if (segments[0] !== '_auth') {
    throw new ReservedKeyError(key, 'auth key must start with the reserved _auth/ prefix');
  }
  return segments;
}

export function assertResourcePrefix(prefix: string): string[] {
  const segments = assertSafePrefix(prefix);
  if (segments[0]?.toLowerCase() === '_auth') {
    throw new ReservedKeyError(prefix, 'resource prefix must not enter the _auth namespace');
  }
  return segments;
}

export function assertAuthPrefix(prefix: string): string[] {
  // Require the slash. A bare "_auth" prefix would also match "_authfoo/".
  if (!prefix.startsWith(AUTH_PREFIX)) {
    throw new ReservedKeyError(prefix, 'auth prefix must start with _auth/');
  }
  const segments = assertSafePrefix(prefix);
  if (segments[0] !== '_auth') {
    throw new ReservedKeyError(prefix, 'auth prefix must be the exact _auth namespace');
  }
  return segments;
}

function wrapReader(base: ObjectReader, checkKey: (key: string) => void): ObjectReader {
  return {
    async get(key) {
      checkKey(key);
      return base.get(key);
    },
    async stream(key) {
      checkKey(key);
      return base.stream(key);
    },
    async head(key) {
      checkKey(key);
      return base.head(key);
    }
  };
}

export function makeResourceReader(base: ObjectReader): ObjectReader {
  return wrapReader(base, (key) => {
    assertResourceKey(key);
  });
}

export function makeAuthReader(base: ObjectReader): ObjectReader {
  return wrapReader(base, (key) => {
    assertAuthKey(key);
  });
}

export function makeResourceWriter(base: ObjectWriter): ObjectWriter {
  return {
    async put(key, body, options) {
      assertResourceKey(key);
      return base.put(key, body, options);
    },
    async delete(key) {
      assertResourceKey(key);
      return base.delete(key);
    },
    async list(prefix) {
      assertResourcePrefix(prefix);
      const entries = await base.list(prefix);
      return entries.filter((entry) => {
        try {
          assertResourceKey(entry.key);
          return true;
        } catch {
          return false;
        }
      });
    }
  };
}

export function makeAuthWriter(base: ObjectWriter): ObjectWriter {
  return {
    async put(key, body, options) {
      assertAuthKey(key);
      return base.put(key, body, options);
    },
    async delete(key) {
      assertAuthKey(key);
      return base.delete(key);
    },
    async list(prefix) {
      assertAuthPrefix(prefix);
      const entries = await base.list(prefix);
      return entries.filter((entry) => {
        try {
          assertAuthKey(entry.key);
          return true;
        } catch {
          return false;
        }
      });
    }
  };
}

export async function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const input = bytes instanceof Uint8Array ? arrayBufferView(bytes) : bytes;
  const digest = await crypto.subtle.digest('SHA-256', input);
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256HexOfString(value: string): Promise<string> {
  return sha256Hex(utf8Encode(value));
}

export interface MemoryObjectStoreOptions {
  initial?: Record<
    string,
    { body: Uint8Array | string; contentType?: string; etag?: string; lastModified?: string }
  >;
  now?: () => number;
  available?: boolean;
}

interface MemoryEntry {
  body: Uint8Array;
  contentType: string;
  etag?: string;
  lastModified: string;
  cacheControl?: string;
}

export interface MemoryReadEvent {
  method: 'get' | 'stream' | 'head';
  key: string;
}

/**
 * In-memory adapter for tests, local development, and e2e fixtures. It records
 * every read so a test can assert that an unauthenticated request performed
 * zero storage accesses.
 */
export class MemoryObjectStore implements ObjectStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly now: () => number;
  private available: boolean;
  readonly readLog: MemoryReadEvent[] = [];
  readonly writeLog: Array<{ method: 'put' | 'delete' | 'list'; key: string }> = [];

  constructor(options: MemoryObjectStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.available = options.available ?? true;
    for (const [key, record] of Object.entries(options.initial ?? {})) {
      const body = typeof record.body === 'string' ? utf8Encode(record.body) : record.body.slice();
      this.entries.set(key, {
        body,
        contentType: record.contentType ?? 'application/octet-stream',
        etag: record.etag,
        lastModified: record.lastModified ?? new Date(this.now()).toISOString()
      });
    }
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  get readCount(): number {
    return this.readLog.length;
  }

  clearReadLog(): void {
    this.readLog.length = 0;
  }

  async flush(): Promise<void> {
    // The memory adapter writes synchronously; this method exists so callers
    // can treat all adapters uniformly.
  }

  private assertAvailable(): void {
    if (!this.available) throw new ObjectStoreUnavailableError();
  }

  private entry(key: string): MemoryEntry {
    this.assertAvailable();
    const entry = this.entries.get(key);
    if (!entry) throw new ObjectNotFoundError(key);
    return entry;
  }

  async get(key: string): Promise<StoredObject> {
    this.readLog.push({ method: 'get', key });
    const entry = this.entry(key);
    return {
      body: entry.body.slice(),
      contentType: entry.contentType,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      size: entry.body.byteLength
    };
  }

  async stream(key: string): Promise<StreamedObject> {
    this.readLog.push({ method: 'stream', key });
    const entry = this.entry(key);
    const body = entry.body;
    return {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        }
      }),
      contentType: entry.contentType,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      size: entry.body.byteLength
    };
  }

  async head(key: string): Promise<ObjectHead> {
    this.readLog.push({ method: 'head', key });
    const entry = this.entry(key);
    return {
      contentType: entry.contentType,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      size: entry.body.byteLength
    };
  }

  async put(
    key: string,
    body: Uint8Array,
    options: { contentType: string; cacheControl?: string }
  ): Promise<void> {
    this.writeLog.push({ method: 'put', key });
    this.assertAvailable();
    const copy = body.slice();
    this.entries.set(key, {
      body: copy,
      contentType: options.contentType,
      etag: await sha256Hex(copy),
      lastModified: new Date(this.now()).toISOString(),
      ...(options.cacheControl !== undefined ? { cacheControl: options.cacheControl } : {})
    });
  }

  async delete(key: string): Promise<void> {
    this.writeLog.push({ method: 'delete', key });
    this.assertAvailable();
    this.entries.delete(key);
  }

  async list(prefix: string): Promise<ObjectListItem[]> {
    this.writeLog.push({ method: 'list', key: prefix });
    this.assertAvailable();
    const out: ObjectListItem[] = [];
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      out.push({
        key,
        size: entry.body.byteLength,
        ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
        lastModified: entry.lastModified
      });
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }
}
