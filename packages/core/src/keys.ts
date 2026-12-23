/**
 * Verification-key parsing helpers. They are pure functions over env strings so
 * each platform adapter can use the same format without core knowing where the
 * value came from.
 *
 * SESSION_VERIFY_KEYS:
 *   JSON array of PEM/base64 strings, or of `{ "key": "...", "kid": "..." }`.
 *   A single PEM/base64 string is also accepted for simple deployments.
 */

import type { SessionVerifyKeyInput } from './session.js';

function asVerifyKey(value: unknown, index: number): SessionVerifyKeyInput {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { key?: unknown }).key === 'string' &&
    (value as { key: string }).key.trim().length > 0
  ) {
    const kid = (value as { kid?: unknown }).kid;
    if (kid !== undefined && (typeof kid !== 'string' || kid.length === 0 || kid.length > 128)) {
      throw new Error(`SESSION_VERIFY_KEYS[${index}].kid must be a non-empty bounded string`);
    }
    return kid === undefined
      ? (value as { key: string }).key.trim()
      : { key: (value as { key: string }).key.trim(), kid };
  }
  throw new Error(`SESSION_VERIFY_KEYS[${index}] must be a key string or { key, kid? }`);
}

export function parseVerifyKeys(value: string | undefined): SessionVerifyKeyInput[] {
  if (value === undefined) return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('SESSION_VERIFY_KEYS JSON array is malformed');
    }
    if (!Array.isArray(parsed)) throw new Error('SESSION_VERIFY_KEYS must be a JSON array');
    return parsed.map((entry, index) => asVerifyKey(entry, index));
  }
  if (trimmed.startsWith('{')) {
    return [asVerifyKey(JSON.parse(trimmed), 0)];
  }
  return [trimmed];
}
