import { describe, expect, it } from 'vitest';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  encodeJws,
  importSigningKey,
  issueSession,
  parseCookieHeader,
  sessionCookieAttributes,
  verifySession,
  verifySessionToken
} from '@veilgate/core';
import { makeConfig, makeKeys, makeCookie, NOW } from './helpers.js';

describe('session JWTs and cookies', () => {
  it('issues and verifies a session with exact issuer and audience', async () => {
    const keys = await makeKeys();
    const config = makeConfig();
    const token = await issueSession(keys.privateKey, {
      sub: 'alice',
      jti: 'abc',
      now: NOW,
      maxAgeSeconds: 60,
      iss: 'https://auth.main.example',
      aud: 'https://main.example'
    });
    const claims = await verifySessionToken(token, [keys.publicSpki], NOW, {
      iss: 'https://auth.main.example',
      aud: 'https://main.example'
    });
    expect(claims).toMatchObject({
      sub: 'alice',
      jti: 'abc',
      iat: NOW,
      exp: NOW + 60,
      iss: 'https://auth.main.example',
      aud: 'https://main.example'
    });
    expect(buildSessionCookie(token, sessionCookieAttributes(config))).toContain(
      '__Host-veilgate_session='
    );
  });

  it('reads only the configured cookie name', async () => {
    const keys = await makeKeys();
    const config = makeConfig();
    const cookie = await makeCookie(keys, config);
    const token = cookie.split(';')[0]!.split('=').slice(1).join('=');
    const header = `other=x; ${config.sessionCookieName}=${token}`;
    expect(
      await verifySession(
        header,
        [keys.publicSpki],
        NOW,
        { iss: 'https://auth.main.example', aud: 'https://main.example' },
        config.sessionCookieName
      )
    ).not.toBeNull();
    expect(
      await verifySession(
        `wrong=${token}`,
        [keys.publicSpki],
        NOW,
        { iss: 'https://auth.main.example', aud: 'https://main.example' },
        config.sessionCookieName
      )
    ).toBeNull();
  });

  it('rejects missing, expired, tampered, wrong-audience, and wrong-issuer tokens', async () => {
    const keys = await makeKeys();
    const config = makeConfig();
    const token = await makeCookie(keys, config);
    const expected = { iss: 'https://auth.main.example', aud: 'https://main.example' };
    const value = token.split(';')[0]!.split('=').slice(1).join('=');
    expect(await verifySessionToken(value, [keys.publicSpki], NOW + 86400 + 1, expected)).toBeNull();
    expect(await verifySessionToken(value, [keys.publicSpki], NOW, {
      iss: expected.iss,
      aud: 'https://other.example'
    })).toBeNull();
    expect(await verifySessionToken(value, [keys.publicSpki], NOW, {
      iss: 'https://other.example',
      aud: expected.aud
    })).toBeNull();
    expect(await verifySessionToken(value.slice(0, -2) + 'AA', [keys.publicSpki], NOW, expected)).toBeNull();
    expect(await verifySessionToken(value, [], NOW, expected)).toBeNull();
    expect(await verifySessionToken(null, [keys.publicSpki], NOW, expected)).toBeNull();
  });

  it('pins EdDSA and typ=JWT', async () => {
    const keys = await makeKeys();
    const signingKey = await importSigningKey(keys.privateKey);
    const token = await encodeJws(
      { alg: 'none', typ: 'JWT' },
      { sub: 'alice', jti: 'abc', iat: NOW, exp: NOW + 60 },
      signingKey
    );
    expect(await verifySessionToken(token, [keys.publicSpki], NOW)).toBeNull();
    const wrongTyp = await encodeJws(
      { alg: 'EdDSA', typ: 'OTHER' },
      { sub: 'alice', jti: 'abc', iat: NOW, exp: NOW + 60 },
      signingKey
    );
    expect(await verifySessionToken(wrongTyp, [keys.publicSpki], NOW)).toBeNull();
  });

  it('supports public-key rotation through kid', async () => {
    const oldKeys = await makeKeys();
    const newKeys = await makeKeys();
    const config = makeConfig();
    const token = await issueSession(newKeys.privateKey, {
      sub: 'alice',
      jti: 'new',
      now: NOW,
      maxAgeSeconds: 60,
      iss: 'https://auth.main.example',
      aud: 'https://main.example',
      kid: 'k2'
    });
    const rotated = [
      { kid: 'k1', key: oldKeys.publicSpki },
      { kid: 'k2', key: newKeys.publicSpki }
    ];
    expect(await verifySessionToken(token, rotated, NOW)).not.toBeNull();
    expect(
      await verifySessionToken(
        token,
        [
          { kid: 'k1', key: oldKeys.publicSpki },
          { kid: 'k3', key: newKeys.publicSpki }
        ],
        NOW
      )
    ).toBeNull();
    // A token without a kid can still be verified by trying the key set.
    const noKid = await issueSession(oldKeys.privateKey, {
      sub: 'alice',
      jti: 'old',
      now: NOW,
      maxAgeSeconds: 60
    });
    expect(await verifySessionToken(noKid, rotated, NOW)).not.toBeNull();
    expect(await makeCookie(oldKeys, config)).toContain('__Host-veilgate_session=');
  });

  it('builds host-only and domain cookies with the required attributes', () => {
    const config = makeConfig('auth-origin', 'domain-cookie');
    const attrs = sessionCookieAttributes(config);
    expect(attrs).toMatchObject({
      name: '__Secure-veilgate_session',
      domain: 'main.example',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      path: '/'
    });
    const cookie = buildSessionCookie('token.value', attrs);
    expect(cookie).toContain('__Secure-veilgate_session=token.value');
    expect(cookie).toContain('Domain=main.example');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');

    const hostOnly = makeConfig();
    const header = buildSessionCookie('token.value', sessionCookieAttributes(hostOnly));
    expect(header).toContain('__Host-veilgate_session=');
    expect(header).not.toContain('Domain=');
    const clear = buildClearSessionCookie(sessionCookieAttributes(hostOnly));
    expect(clear).toContain('Max-Age=0');
    expect(clear).toContain('Expires=');
    expect(clear).not.toContain('Domain=');
  });

  it('parses duplicate cookie names with last-wins semantics', () => {
    expect(parseCookieHeader('a=1; b=2; a=3').a).toBe('3');
    expect(parseCookieHeader(null)).toEqual({});
  });

  it('rejects malformed payload shapes even with a valid signature', async () => {
    const keys = await makeKeys();
    const signingKey = await importSigningKey(keys.privateKey);
    const token = await encodeJws(
      { alg: 'EdDSA', typ: 'JWT' },
      { sub: 'alice', jti: 'abc', iat: NOW, exp: NOW + 60, aud: 5 },
      signingKey
    );
    expect(await verifySessionToken(token, [keys.publicSpki], NOW)).toBeNull();
  });
});
