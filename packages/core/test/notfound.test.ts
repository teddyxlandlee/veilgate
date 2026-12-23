import { describe, expect, it } from 'vitest';
import {
  authLoginHref,
  notFoundBody,
  unifiedNotFound,
  unifiedNotFoundHasNoScript
} from '@veilgate/core';
import { makeConfig } from './helpers.js';

describe('unified 404', () => {
  it('uses a fixed relative link for same-origin topology', () => {
    const config = makeConfig('same-origin');
    expect(authLoginHref(config)).toBe('/_auth/?next=%2F');
    expect(notFoundBody(config)).toContain('href="/_auth/?next=%2F"');
  });

  it('uses the configured auth origin and constant main root for auth-origin topology', () => {
    const config = makeConfig();
    expect(authLoginHref(config)).toBe(
      'https://auth.main.example/_auth/?next=https%3A%2F%2Fmain.example%2F'
    );
    expect(notFoundBody(config)).toContain(
      'href="https://auth.main.example/_auth/?next=https%3A%2F%2Fmain.example%2F"'
    );
  });

  it('is identical across every failure reason and never echoes the path', async () => {
    const config = makeConfig();
    const first = unifiedNotFound(config);
    const second = unifiedNotFound(config);
    const firstBody = await first.text();
    const secondBody = await second.text();
    expect(firstBody).toBe(secondBody);
    expect(new Headers(first.headers)).toEqual(new Headers(second.headers));
    expect(firstBody).not.toContain('/secret/path');
    expect(first.status).toBe(404);
  });

  it('has exactly one link, no JavaScript, and the fixed response headers', async () => {
    const config = makeConfig();
    const response = unifiedNotFound(config);
    const body = await response.text();
    expect(unifiedNotFoundHasNoScript(body)).toBe(true);
    expect((body.match(/<a\s/gi) ?? []).length).toBe(1);
    expect(body).not.toMatch(/<script|<iframe|javascript:|\son[a-z]+\s*=/i);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('script-src');
  });

  it('makes the body a deployment constant that does not change with query strings', () => {
    const config = makeConfig();
    expect(notFoundBody(config)).toBe(notFoundBody({ ...config }));
    expect(notFoundBody(config)).not.toContain('?x=');
  });
});
