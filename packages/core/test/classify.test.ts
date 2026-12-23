import { describe, expect, it } from 'vitest';
import { authSubpath, classifyPath, decodePath, PathRejection } from '@veilgate/core';

describe('path classifier', () => {
  const cases: Array<[string, 'auth' | 'gate' | 'reject']> = [
    ['/_auth', 'auth'],
    ['/_auth/', 'auth'],
    ['/_auth/verify', 'auth'],
    ['/_auth/app.js', 'auth'],
    ['/%5Fauth/verify', 'auth'],
    ['/_auth%2Fverify', 'reject'],
    ['/_auth/%2e%2e/read/x', 'reject'],
    ['/_auth/./x', 'reject'],
    ['/_auth%ZZ', 'reject'],
    ['/_auth\\verify', 'reject'],
    ['/_auth\u0000x', 'reject'],
    ['/_authfoo', 'gate'],
    ['/read/_auth/x', 'gate'],
    ['/_AUTH/x', 'gate'],
    ['/_Auth/x', 'gate'],
    ['/', 'gate'],
    ['/files/a.txt', 'gate'],
    ['//_auth/verify', 'auth'],
    ['/files/%252e%252e/x', 'gate'],
    ['/files/%5Cx', 'reject'],
    ['/files/%00x', 'reject']
  ];

  it.each(cases)('classifies %s as %s', (path, kind) => {
    expect(classifyPath(path).kind).toBe(kind);
  });

  it('is case-sensitive for the reserved segment', () => {
    expect(classifyPath('/_AUTH/verify').kind).toBe('gate');
    expect(classifyPath('/_Auth').kind).toBe('gate');
  });

  it('only reserves the root path segment', () => {
    expect(classifyPath('/read/_auth/x').kind).toBe('gate');
    expect(authSubpath('/read/_auth/x').ok).toBe(false);
  });

  it('rejects dot segments and encoded separators before decoding ambiguity', () => {
    expect(() => decodePath('/a/../b')).toThrow(PathRejection);
    expect(() => decodePath('/a/%2e%2e/b')).toThrow(PathRejection);
    expect(() => decodePath('/a/%2f/b')).toThrow(PathRejection);
    expect(() => decodePath('/a%2Fb')).toThrow(PathRejection);
    expect(() => decodePath('/a%5cb')).toThrow(PathRejection);
  });

  it('exposes decoded auth subpaths', () => {
    expect(authSubpath('/%5Fauth/verify')).toEqual({ ok: true, segments: ['verify'] });
    expect(authSubpath('/_auth/')).toEqual({ ok: true, segments: [] });
    expect(authSubpath('/_auth')).toEqual({ ok: true, segments: [] });
    expect(authSubpath('/_authfoo')).toEqual({ ok: false });
  });
});
