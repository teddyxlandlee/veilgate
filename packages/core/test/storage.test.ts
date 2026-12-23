import { describe, expect, it } from 'vitest';
import {
  AUTH_PREFIX,
  MemoryObjectStore,
  ObjectNotFoundError,
  ObjectStoreUnavailableError,
  ReservedKeyError,
  assertAuthKey,
  assertResourceKey,
  assertSafeKey,
  makeAuthReader,
  makeAuthWriter,
  makeResourceReader,
  makeResourceWriter
} from '@veilgate/core';

describe('storage ports and key-space isolation', () => {
  it('refuses reserved and unsafe resource keys', async () => {
    const store = new MemoryObjectStore();
    const reader = makeResourceReader(store);
    for (const key of [
      '_auth/revoked.json',
      '_auth/',
      '_AUTH/x',
      '_Auth/x',
      '../_auth/x',
      '/absolute',
      'x\\y',
      'x\u0000y',
      'x//y',
      'x/./y',
      'x/../_auth/y'
    ]) {
      await expect(reader.get(key)).rejects.toBeInstanceOf(ReservedKeyError);
      await expect(reader.head(key)).rejects.toBeInstanceOf(ReservedKeyError);
      await expect(reader.stream(key)).rejects.toBeInstanceOf(ReservedKeyError);
    }
  });

  it('allows a deep _auth segment in a resource key but not a top-level one', () => {
    expect(() => assertResourceKey('read/_auth/x')).not.toThrow();
    expect(() => assertResourceKey('_authfoo/x')).not.toThrow();
    expect(() => assertResourceKey('_auth/x')).toThrow(ReservedKeyError);
    expect(() => assertResourceKey('_AUTH/x')).toThrow(ReservedKeyError);
  });

  it('allows only the exact _auth prefix for auth keys', () => {
    expect(() => assertAuthKey('_auth/revoked.json')).not.toThrow();
    expect(() => assertAuthKey('_auth')).toThrow(ReservedKeyError);
    expect(() => assertAuthKey('_authfoo/x')).toThrow(ReservedKeyError);
    expect(() => assertAuthKey('_AUTH/x')).toThrow(ReservedKeyError);
    expect(() => assertAuthKey('files/x')).toThrow(ReservedKeyError);
    expect(AUTH_PREFIX).toBe('_auth/');
  });

  it('enforces scope on readers and writers', async () => {
    const store = new MemoryObjectStore();
    await store.put('_auth/revoked.json', new TextEncoder().encode('[]'), {
      contentType: 'application/json'
    });
    await store.put('cases/a/file.txt', new TextEncoder().encode('resource'), {
      contentType: 'text/plain'
    });
    const resourceReader = makeResourceReader(store);
    const authReader = makeAuthReader(store);
    await expect(authReader.get('_auth/revoked.json')).resolves.toBeDefined();
    await expect(authReader.get('cases/a/file.txt')).rejects.toBeInstanceOf(ReservedKeyError);
    await expect(resourceReader.get('cases/a/file.txt')).resolves.toBeDefined();
    await expect(resourceReader.get('_auth/revoked.json')).rejects.toBeInstanceOf(ReservedKeyError);

    const resourceWriter = makeResourceWriter(store);
    const authWriter = makeAuthWriter(store);
    await expect(
      resourceWriter.put('_auth/x', new Uint8Array(), { contentType: 'text/plain' })
    ).rejects.toBeInstanceOf(ReservedKeyError);
    await expect(
      authWriter.put('cases/x', new Uint8Array(), { contentType: 'text/plain' })
    ).rejects.toBeInstanceOf(ReservedKeyError);
    await expect(
      resourceWriter.put('_AUTH/x', new Uint8Array(), { contentType: 'text/plain' })
    ).rejects.toBeInstanceOf(ReservedKeyError);
    await authWriter.put('_auth/new.json', new Uint8Array(), { contentType: 'application/json' });
    await expect(authReader.get('_auth/new.json')).resolves.toBeDefined();
  });

  it('enforces scope on list prefixes and does not leak cross-namespace entries', async () => {
    const store = new MemoryObjectStore();
    await store.put('cases/a', new Uint8Array([1]), { contentType: 'text/plain' });
    await store.put('_auth/x', new Uint8Array([2]), { contentType: 'text/plain' });
    const resourceWriter = makeResourceWriter(store);
    const authWriter = makeAuthWriter(store);
    await expect(resourceWriter.list('_auth/')).rejects.toBeInstanceOf(ReservedKeyError);
    await expect(resourceWriter.list('_AUTH/')).rejects.toBeInstanceOf(ReservedKeyError);
    await expect(authWriter.list('cases/')).rejects.toBeInstanceOf(ReservedKeyError);
    // A bare "_auth" prefix would also match "_authfoo/" and is refused.
    await expect(authWriter.list('_auth')).rejects.toBeInstanceOf(ReservedKeyError);
    const listed = await resourceWriter.list('cases/');
    expect(listed.map((entry) => entry.key)).toEqual(['cases/a']);
    expect((await authWriter.list('_auth/')).map((entry) => entry.key)).toEqual(['_auth/x']);
  });

  it('rejects unsafe keys at the assert layer', () => {
    for (const key of ['', '/x', 'x\\y', 'x\u0000y', 'x//y', 'x/./y', 'x/../y', 'x/']) {
      expect(() => assertSafeKey(key)).toThrow(ReservedKeyError);
    }
    expect(() => assertSafeKey('cases/v/1/files/a.txt')).not.toThrow();
  });

  it('records reads so unauthenticated requests can be proven zero-read', async () => {
    const store = new MemoryObjectStore();
    await store.put('files/a.txt', new TextEncoder().encode('hello'), {
      contentType: 'text/plain'
    });
    store.clearReadLog();
    await store.get('files/a.txt');
    await store.head('files/a.txt');
    expect(store.readLog.map((entry) => entry.method)).toEqual(['get', 'head']);
    expect(store.readCount).toBe(2);
    await expect(store.get('missing')).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it('maps unavailability to a typed error', async () => {
    const store = new MemoryObjectStore();
    store.setAvailable(false);
    await expect(store.get('anything')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(store.head('anything')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(store.list('anything')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
  });
});
