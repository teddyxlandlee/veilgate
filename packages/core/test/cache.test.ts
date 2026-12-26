import { describe, expect, it } from 'vitest';
import {
  GUARDED_DOCUMENT_CACHE_CONTROL,
  GUARDED_IMMUTABLE_CACHE_CONTROL,
  MAX_RESOURCE_CACHE_AGE_SECONDS,
  cacheControlForPolicy,
  etagModeForResolution,
  ifNoneMatchMatches,
  normalizeStoredEtag
} from '@veilgate/core';

describe('cache policy helpers', () => {
  it('keeps the two presets private and bounded', () => {
    expect(cacheControlForPolicy(undefined)).toBe(GUARDED_DOCUMENT_CACHE_CONTROL);
    expect(cacheControlForPolicy('revalidate')).toBe('private, no-cache');
    expect(cacheControlForPolicy('immutable')).toBe(
      'private, max-age=31536000, immutable'
    );
    for (const policy of [undefined, 'revalidate', 'immutable'] as const) {
      expect(cacheControlForPolicy(policy)).not.toMatch(/\bpublic\b/);
      expect(cacheControlForPolicy(policy)).toContain('private');
    }
  });

  it('builds structured private policies without exposing raw directives', () => {
    expect(cacheControlForPolicy({ maxAgeSeconds: 60 })).toBe('private, max-age=60');
    expect(cacheControlForPolicy({ maxAgeSeconds: 60, immutable: true })).toBe(
      'private, max-age=60, immutable'
    );
    expect(
      cacheControlForPolicy({
        maxAgeSeconds: 60,
        staleWhileRevalidateSeconds: 30
      })
    ).toBe('private, max-age=60, stale-while-revalidate=30');
  });

  it('rejects malformed structured policies instead of guessing', () => {
    for (const policy of [
      { maxAgeSeconds: 0 },
      { maxAgeSeconds: -1 },
      { maxAgeSeconds: 1.5 },
      { maxAgeSeconds: MAX_RESOURCE_CACHE_AGE_SECONDS + 1 },
      { maxAgeSeconds: 60, immutable: 'yes' as unknown as boolean },
      { maxAgeSeconds: 60, immutable: true, staleWhileRevalidateSeconds: 30 },
      { maxAgeSeconds: 60, staleWhileRevalidateSeconds: 0 }
    ]) {
      expect(() => cacheControlForPolicy(policy as never)).toThrow();
    }
  });

  it('fails closed on an untyped string policy', () => {
    expect(cacheControlForPolicy('public, max-age=999' as never)).toBe(
      GUARDED_DOCUMENT_CACHE_CONTROL
    );
  });

  it('normalises safe stored ETags and rejects header-unsafe values', () => {
    expect(normalizeStoredEtag('abc123')).toBe('"abc123"');
    expect(normalizeStoredEtag('"abc123"')).toBe('"abc123"');
    expect(normalizeStoredEtag('W/"abc123"')).toBe('W/"abc123"');
    expect(normalizeStoredEtag('W/abc123')).toBe('W/"abc123"');
    for (const value of [
      '',
      'bad"tag',
      'bad tag',
      'bad\r\ntag',
      'bad,tag',
      'a'.repeat(257),
      undefined,
      null
    ]) {
      expect(normalizeStoredEtag(value)).toBeNull();
    }
  });

  it('matches weak response validators and accepts only the three modes', () => {
    expect(ifNoneMatchMatches('W/"abc"', 'W/"abc"')).toBe(true);
    expect(ifNoneMatchMatches('"abc"', 'W/"abc"')).toBe(true);
    expect(ifNoneMatchMatches('*', '"abc"')).toBe(true);
    expect(ifNoneMatchMatches('"other"', '"abc"')).toBe(false);
    expect(etagModeForResolution(undefined)).toBe('content');
    expect(etagModeForResolution('stored')).toBe('stored');
    expect(etagModeForResolution('none')).toBe('none');
    expect(() => etagModeForResolution('public')).toThrow();
  });
});
