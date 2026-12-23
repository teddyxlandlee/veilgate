/**
 * One-time login-code stores for the main-callback handoff.
 *
 * The code is an opaque random value, never a session JWT. Only a hash of it
 * is persisted under `_auth/login-codes/`, so a leaked auth-state object does
 * not hand out a session. The final session is minted only by exchange after
 * this record is consumed.
 */

import {
  ObjectNotFoundError,
  sha256HexOfString,
  toBase64Url,
  randomBytes,
  type ObjectReader,
  type ObjectWriter
} from '@veilgate/core';
import type {
  IssuedLoginCode,
  LoginCodeRecord,
  LoginCodeStore
} from './types.js';

export const LOGIN_CODE_PREFIX = '_auth/login-codes/';
export const DEFAULT_LOGIN_CODE_TTL_SECONDS = 60;

function codeKey(code: string): Promise<string> {
  return sha256HexOfString(code).then((hash) => `${LOGIN_CODE_PREFIX}${hash}.json`);
}

function validRecord(value: unknown): value is LoginCodeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<LoginCodeRecord>;
  return (
    typeof record.sub === 'string' &&
    record.sub.length > 0 &&
    typeof record.jti === 'string' &&
    record.jti.length > 0 &&
    typeof record.method === 'string' &&
    record.method.length > 0 &&
    typeof record.iss === 'string' &&
    record.iss.length > 0 &&
    typeof record.aud === 'string' &&
    record.aud.length > 0 &&
    Number.isInteger(record.iat) &&
    Number.isInteger(record.exp) &&
    typeof record.next === 'string' &&
    record.next.length > 0 &&
    record.next.length <= 2048
  );
}

function newCode(): string {
  return toBase64Url(randomBytes(32));
}

/** Atomic in-process store for tests, development, and single-isolate use. */
export function createMemoryLoginCodeStore(now: () => number = () => Date.now() / 1000): LoginCodeStore {
  const records = new Map<string, LoginCodeRecord>();
  return {
    async issue(record) {
      const code = newCode();
      records.set(code, { ...record });
      return { code, expiresAt: record.exp };
    },
    async consume(code, at) {
      const record = records.get(code);
      if (!record) return null;
      records.delete(code);
      if (record.exp < at) return null;
      return { ...record };
    }
  };
}

export interface ObjectLoginCodeStoreOptions {
  reader: ObjectReader;
  writer: ObjectWriter;
}

/**
 * Persistent auth-state store. The delete is the consume. This port does not
 * provide compare-and-swap on arbitrary object stores, so deployments that can
 * have concurrent exchangers should use a backend with conditional writes or
 * KV `delete` semantics that make this operation atomic.
 */
export function createObjectLoginCodeStore(
  options: ObjectLoginCodeStoreOptions
): LoginCodeStore {
  return {
    async issue(record) {
      const code = newCode();
      const key = await codeKey(code);
      await options.writer.put(key, new TextEncoder().encode(JSON.stringify({ v: 1, ...record })), {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'no-store'
      });
      return { code, expiresAt: record.exp };
    },
    async consume(code, at) {
      if (typeof code !== 'string' || code.length === 0 || code.length > 4096) return null;
      const key = await codeKey(code);
      let stored;
      try {
        stored = await options.reader.get(key);
      } catch (error) {
        if (error instanceof ObjectNotFoundError) return null;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stored.body));
      } catch {
        // Corrupt auth state is not a valid code; remove it so it cannot be
        // replayed after an operator fixes the store.
        await options.writer.delete(key).catch(() => undefined);
        return null;
      }
      const record = (parsed as { record?: unknown }).record ?? parsed;
      if (!validRecord(record)) {
        await options.writer.delete(key).catch(() => undefined);
        return null;
      }
      if (record.exp < at) {
        await options.writer.delete(key).catch(() => undefined);
        return null;
      }
      // Consume before returning. If delete fails, the code must not be
      // accepted, otherwise a replay would be possible.
      await options.writer.delete(key);
      return { ...record };
    }
  };
}

export type { IssuedLoginCode };
