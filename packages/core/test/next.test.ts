import { describe, expect, it } from 'vitest';
import { sanitizeNextUrl } from '@veilgate/core';
import { makeConfig } from './helpers.js';

describe('next validation', () => {
  it('keeps same-origin returns relative and defaults to /', () => {
    const config = makeConfig('same-origin');
    expect(sanitizeNextUrl(undefined, config)).toBe('/');
    expect(sanitizeNextUrl('/files/a?x=1#h', config)).toBe('/files/a?x=1#h');
    expect(sanitizeNextUrl('https://main.example/files/a', config)).toBe('/files/a');
  });

  it('returns absolute main-origin URLs in auth-origin mode', () => {
    const config = makeConfig();
    expect(sanitizeNextUrl(undefined, config)).toBe('https://main.example/');
    expect(sanitizeNextUrl('/files/a', config)).toBe('https://main.example/files/a');
    expect(sanitizeNextUrl('https://main.example/files/a?q=1', config)).toBe(
      'https://main.example/files/a?q=1'
    );
  });

  it('rejects external, protocol-relative, backslash, control, userinfo, and auth-origin targets', () => {
    for (const mode of ['same-origin', 'auth-origin'] as const) {
      const config = makeConfig(mode);
      for (const bad of [
        'https://evil.example/',
        '//evil.example/',
        '///evil.example/',
        '/\\evil.example/',
        'https://user:pass@main.example/',
        'https://auth.main.example/',
        '/_auth/',
        '/_auth/verify',
        '/%5Fauth/verify',
        '/a\u0000b',
        `/${'x'.repeat(3000)}`
      ]) {
        expect(sanitizeNextUrl(bad, config)).toBe(
          mode === 'same-origin' ? '/' : 'https://main.example/'
        );
      }
    }
  });

  it('rejects a different port on the main host', () => {
    const config = makeConfig();
    expect(sanitizeNextUrl('https://main.example:8443/files/a', config)).toBe(
      'https://main.example/'
    );
  });

  it('does not accept the auth origin as a fallback target', () => {
    const config = makeConfig();
    expect(sanitizeNextUrl('https://auth.main.example/_auth/', config)).toBe(
      'https://main.example/'
    );
  });
});
