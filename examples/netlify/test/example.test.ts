import { describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  exportRawPublicKey,
  signEd25519,
  toBase64Url,
  utf8Encode
} from '@veilgate/core';
import { issueVeilgateCertificate } from '@veilgate/login-cert';
import { makeKeys } from '../../../packages/core/test/helpers.js';
import { createExampleGateway } from '../src/gateway.js';
import { PROTECTED_SITE } from '../src/site.js';

const NOW = 1_800_000_000;
const MAIN_HOST = 'site.example';
const AUTH_HOST = 'auth.site.example';
const BRIDGE_CREDENTIAL = 'bridge-secret-for-tests';

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function cookieHeader(response: Response, name = '__Host-veilgate_session'): string {
  const setCookie = response.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  const value = (setCookie as string).split(';')[0]!.split('=').slice(1).join('=');
  return `${name}=${value}`;
}

async function makeHarness() {
  const ca = await makeKeys();
  const session = await makeKeys();
  const user = await makeKeys();
  const certificate = await issueVeilgateCertificate(ca.privateKey, {
    sub: 'demo-user',
    pub: await exportRawPublicKey(user.publicKey),
    iat: NOW,
    ttlSeconds: 3600
  });

  const env = {
    PUBLIC_HOST: MAIN_HOST,
    AUTH_HOST,
    AUTH_MODE: 'auth-origin',
    SESSION_HANDOFF: 'main-callback',
    SESSION_SIGNING_KEY: session.privatePem,
    SESSION_VERIFY_KEYS: base64(session.publicSpki),
    VEILGATE_CA_PUBLIC_KEY: base64(ca.publicSpki),
    VEILGATE_EXPECTED_ISSUER: 'veilgate-ca',
    AUTH_BRIDGE_CREDENTIAL: BRIDGE_CREDENTIAL
  };

  const authStore = new MemoryObjectStore();
  const siteStore = new MemoryObjectStore({
    initial: Object.fromEntries(
      Object.entries(PROTECTED_SITE).map(([key, value]) => [
        key,
        { body: value.body, contentType: value.contentType }
      ])
    )
  });
  let handler: ReturnType<typeof createExampleGateway>;
  const exchangeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(input, init);
    return await handler(request);
  }) as typeof fetch;

  handler = createExampleGateway({
    env,
    authStore,
    siteStore,
    fetch: exchangeFetch,
    cache: null,
    now: () => NOW,
    log: () => {}
  });

  async function login(): Promise<Response> {
    const timestamp = NOW;
    const signature = await signEd25519(
      user.privateKey,
      utf8Encode(`${timestamp}|${AUTH_HOST}`)
    );
    return await handler(
      new Request(`https://${AUTH_HOST}/_auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          certificate: certificate.raw,
          timestamp,
          host: AUTH_HOST,
          signature: toBase64Url(signature),
          next: `https://${MAIN_HOST}/`
        })
      })
    );
  }

  return { handler, authStore, siteStore, login, certificate, user };
}

describe('Netlify example', () => {
  it('hides resources, serves the panel, and completes the main-callback handoff', async () => {
    const { handler, authStore, siteStore, login } = await makeHarness();
    authStore.clearReadLog();
    siteStore.clearReadLog();

    const root = await handler(new Request(`https://${MAIN_HOST}/`));
    const missing = await handler(new Request(`https://${MAIN_HOST}/not-there`));
    expect(root.status).toBe(404);
    expect(missing.status).toBe(404);
    const rootBody = await root.text();
    expect(rootBody).toBe(await missing.text());
    expect(rootBody).not.toContain('受保护内容');
    // No resource storage was read before a valid session.
    expect(siteStore.readCount).toBe(0);
    expect(authStore.readCount).toBe(0);

    const panel = await handler(new Request(`https://${AUTH_HOST}/_auth/`));
    expect(panel.status).toBe(200);
    expect(await panel.text()).toContain('Veilgate 认证面板');

    const verify = await login();
    expect(verify.status).toBe(200);
    const verified = await verify.json();
    expect(verified).toMatchObject({ sub: 'demo-user', next: `https://${MAIN_HOST}/` });
    expect(typeof verified.loginCode).toBe('string');

    const complete = await handler(
      new Request(
        `https://${MAIN_HOST}/_auth/complete?code=${encodeURIComponent(verified.loginCode)}`
      )
    );
    expect(complete.status).toBe(200);
    const setCookie = complete.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('__Host-veilgate_session=');
    expect(setCookie).not.toContain('Domain=');
    expect(await complete.text()).not.toContain('<script');

    const cookie = cookieHeader(complete);
    const page = await handler(
      new Request(`https://${MAIN_HOST}/`, { headers: { cookie } })
    );
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBeTruthy();
    expect(await page.text()).toContain('受保护内容');

    const style = await handler(
      new Request(`https://${MAIN_HOST}/style.css`, { headers: { cookie } })
    );
    expect(style.status).toBe(200);
    expect(style.headers.get('content-type')).toBe('text/css; charset=utf-8');

    const replay = await handler(
      new Request(
        `https://${MAIN_HOST}/_auth/complete?code=${encodeURIComponent(verified.loginCode)}`
      )
    );
    expect(replay.status).toBe(401);
    expect(replay.headers.get('set-cookie')).toBeNull();
  });

  it('redirects the auth root to the panel and fails closed elsewhere', async () => {
    const { handler, login } = await makeHarness();

    const preview = await handler(
      new Request('https://preview.netlify.app/_auth/')
    );
    expect(preview.status).toBe(404);

    const authRoot = await handler(
      new Request(`https://${AUTH_HOST}/?next=${encodeURIComponent('/files/a')}`)
    );
    expect(authRoot.status).toBe(302);
    expect(authRoot.headers.get('location')).toBe('/_auth/?next=%2Ffiles%2Fa');
    expect(authRoot.headers.get('cache-control')).toBe('no-store');
    expect(authRoot.headers.get('netlify-cdn-cache-control')).toBe('no-store');

    const authIndex = await handler(new Request(`https://${AUTH_HOST}/index.html`));
    expect(authIndex.status).toBe(302);
    expect(authIndex.headers.get('location')).toBe('/_auth/');

    const insecureAuthRoot = await handler(new Request(`http://${AUTH_HOST}/`));
    expect(insecureAuthRoot.status).toBe(404);

    const mainRoot = await handler(new Request(`https://${MAIN_HOST}/`));
    expect(mainRoot.status).toBe(404);

    const previewRoot = await handler(new Request('https://preview.netlify.app/'));
    expect(previewRoot.status).toBe(404);

    const mainOriginAuthPanel = await handler(
      new Request(`https://${MAIN_HOST}/_auth/`)
    );
    expect(mainOriginAuthPanel.status).toBe(404);

    const wrongProof = await handler(
      new Request(`https://${AUTH_HOST}/_auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          certificate: 'not-a-certificate',
          timestamp: NOW,
          host: AUTH_HOST,
          signature: 'not-a-signature'
        })
      })
    );
    expect(wrongProof.status).toBe(401);
    expect((await wrongProof.json()).error).toBe('certificate-missing');

    const valid = await login();
    expect(valid.status).toBe(200);
  });
});
