import { describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  exportRawPublicKey,
  handle,
  signEd25519,
  toBase64Url,
  utf8Encode,
  type DeploymentConfig,
  type ObjectStore,
  type RuntimeContext
} from '@veilgate/core';
import { createAuthRuntime } from '@veilgate/auth';
import {
  VeilgateCertificateLoginMethod,
  issueVeilgateCertificate,
  verifyVeilgateCertificate
} from '@veilgate/login-cert';
import {
  NOW,
  makeConfig,
  makeContext,
  makeKeys,
  type TestKeyMaterial
} from '../../../packages/core/test/helpers.js';

const AUTH_HOST = 'auth.main.example';

function authRequest(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Request {
  const headers = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://${AUTH_HOST}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(body !== undefined ? { body } : {})
  });
}

async function makeUserKeys(): Promise<TestKeyMaterial> {
  return await makeKeys();
}

async function makeCertificate(
  ca: TestKeyMaterial,
  user: TestKeyMaterial,
  options: { sub?: string; jti?: string; iat?: number; ttlSeconds?: number } = {}
) {
  const rawPub = await exportRawPublicKey(user.publicKey);
  return await issueVeilgateCertificate(ca.privateKey, {
    sub: options.sub ?? 'alice',
    pub: rawPub,
    iat: options.iat ?? NOW,
    ttlSeconds: options.ttlSeconds ?? 90 * 86400,
    ...(options.jti !== undefined ? { jti: options.jti } : {})
  });
}

async function proof(
  user: TestKeyMaterial,
  timestamp: number,
  host = AUTH_HOST
): Promise<string> {
  const signature = await signEd25519(
    user.privateKey,
    utf8Encode(`${timestamp}|${host}`)
  );
  return toBase64Url(signature);
}

interface VeilgateCertHarness {
  config: DeploymentConfig;
  store: ObjectStore;
  auth: ReturnType<typeof createAuthRuntime>;
  ctx: RuntimeContext;
  clock: { now: number };
  ca: TestKeyMaterial;
  user: TestKeyMaterial;
  certificate: Awaited<ReturnType<typeof makeCertificate>>;
  method: VeilgateCertificateLoginMethod;
}

async function makeHarness(options: {
  config?: DeploymentConfig;
  store?: ObjectStore;
  methodOptions?: ConstructorParameters<typeof VeilgateCertificateLoginMethod>[0];
  certificateOptions?: Parameters<typeof makeCertificate>[2];
} = {}): Promise<VeilgateCertHarness> {
  const config = options.config ?? makeConfig('auth-origin', 'domain-cookie');
  const store = options.store ?? new MemoryObjectStore();
  const clock = { now: NOW };
  const ca = await makeUserKeys();
  const user = await makeUserKeys();
  const certificate = await makeCertificate(ca, user, options.certificateOptions);
  const method = new VeilgateCertificateLoginMethod({
    caPublicKey: ca.publicSpki,
    ...(options.methodOptions ?? {})
  });
  const sessionKeys = await makeKeys();
  const auth = createAuthRuntime({
    config,
    login: method,
    signingKey: sessionKeys.privateKey,
    authReader: store,
    authWriter: store
  });
  const ctx = makeContext({
    config,
    store,
    verifyKeys: [sessionKeys.publicSpki],
    now: clock.now,
    auth
  });
  Object.defineProperty(ctx, 'now', { value: () => clock.now });
  return { config, store, auth, ctx, clock, ca, user, certificate, method };
}

async function login(
  harness: VeilgateCertHarness,
  override: {
    certificate?: string;
    timestamp?: number;
    host?: string;
    signature?: string;
    next?: unknown;
    signer?: TestKeyMaterial;
  } = {}
): Promise<Response> {
  const timestamp = override.timestamp ?? Math.floor(harness.clock.now);
  const host = override.host ?? AUTH_HOST;
  const signature =
    override.signature ??
    (await proof(override.signer ?? harness.user, timestamp, host));
  return await handle(
    authRequest('/_auth/verify', {
      method: 'POST',
      body: {
        certificate: override.certificate ?? harness.certificate.raw,
        timestamp,
        host,
        signature,
        ...(override.next !== undefined ? { next: override.next } : {})
      }
    }),
    harness.ctx
  );
}

function setCookie(response: Response): string {
  return response.headers.get('set-cookie') ?? '';
}

describe('Veilgate certificate issuance and verification', () => {
  it('round-trips a certificate and rejects a wrong CA', async () => {
    const ca = await makeKeys();
    const otherCa = await makeKeys();
    const user = await makeKeys();
    const certificate = await makeCertificate(ca, user);
    const verified = await verifyVeilgateCertificate(certificate.raw, ca.publicSpki, { now: NOW });
    expect(verified.sub).toBe('alice');
    expect(verified.jti).toBe(certificate.jti);
    expect(verified.pubBytes).toHaveLength(32);
    await expect(
      verifyVeilgateCertificate(certificate.raw, otherCa.publicSpki, { now: NOW })
    ).rejects.toMatchObject({ code: 'bad-signature' });
  });

  it('enforces certificate lifetime and issuer pinning', async () => {
    const ca = await makeKeys();
    const user = await makeKeys();
    const expired = await makeCertificate(ca, user, {
      iat: NOW - 100,
      ttlSeconds: 1
    });
    await expect(
      verifyVeilgateCertificate(expired.raw, ca.publicSpki, { now: NOW })
    ).rejects.toMatchObject({ code: 'expired' });
    const fresh = await makeCertificate(ca, user);
    await expect(
      verifyVeilgateCertificate(fresh.raw, ca.publicSpki, { now: NOW, iss: 'other-ca' })
    ).rejects.toMatchObject({ code: 'issuer' });
  });
});

describe('Veilgate certificate login adapter', () => {
  it('logs in with a fresh holder proof and sets the topology cookie', async () => {
    const harness = await makeHarness();
    const response = await login(harness);
    expect(response.status).toBe(200);
    const cookie = setCookie(response);
    expect(cookie).toContain('__Secure-veilgate_session=');
    expect(cookie).toContain('Domain=main.example');
    const payload = await response.json();
    expect(payload).toMatchObject({ sub: 'alice', jti: harness.certificate.jti });
  });

  it('rejects a wrong private-key proof, host, timestamp, and certificate shape', async () => {
    const harness = await makeHarness();
    const wrongSigner = await makeKeys();
    const wrongProof = await login(harness, { signer: wrongSigner });
    expect(wrongProof.status).toBe(401);
    expect(setCookie(wrongProof)).toBe('');
    expect((await wrongProof.json()).error).toBe('signature-invalid');

    const wrongHost = await login(harness, { host: 'evil.example' });
    expect(wrongHost.status).toBe(401);
    expect((await wrongHost.json()).error).toBe('host-mismatch');

    const stale = await login(harness, {
      timestamp: Math.floor(harness.clock.now) - 31
    });
    expect(stale.status).toBe(401);
    expect((await stale.json()).error).toBe('timestamp-skew');

    const missing = await handle(
      authRequest('/_auth/verify', { method: 'POST', body: { certificate: '' } }),
      harness.ctx
    );
    expect(missing.status).toBe(401);
    expect((await missing.json()).error).toBe('certificate-missing');
  });

  it('rejects expired and tampered certificates', async () => {
    const harness = await makeHarness({
      certificateOptions: { iat: NOW - 500, ttlSeconds: 100 }
    });
    const expired = await login(harness);
    expect(expired.status).toBe(401);
    expect((await expired.json()).error).toBe('certificate-expired');

    const validHarness = await makeHarness();
    const parts = validHarness.certificate.raw.split('.');
    const payloadFirst = parts[1]!.slice(0, 1);
    parts[1] = (payloadFirst === 'e' ? 'f' : 'e') + parts[1]!.slice(1);
    const tampered = parts.join('.');
    const bad = await login(validHarness, { certificate: tampered });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error).toBe('certificate-invalid');
  });

  it('rejects revoked certificates and treats a missing list as empty', async () => {
    const harness = await makeHarness();
    const jti = harness.certificate.jti;
    await harness.store.put(
      '_auth/revoked.json',
      new TextEncoder().encode(JSON.stringify({ revoked: [jti] })),
      { contentType: 'application/json' }
    );
    // A new method instance has a cold revocation cache.
    harness.method = new VeilgateCertificateLoginMethod({
      caPublicKey: harness.ca.publicSpki
    });
    // Rebuild the auth runtime with the new adapter.
    const sessionKeys = await makeKeys();
    const auth = createAuthRuntime({
      config: harness.config,
      login: harness.method,
      signingKey: sessionKeys.privateKey,
      authReader: harness.store,
      authWriter: harness.store
    });
    Object.defineProperty(harness.ctx, 'auth', { value: auth, configurable: true });
    const revoked = await login(harness);
    expect(revoked.status).toBe(401);
    expect((await revoked.json()).error).toBe('certificate-revoked');

    const emptyStore = new MemoryObjectStore();
    const emptyHarness = await makeHarness({ store: emptyStore });
    const ok = await login(emptyHarness);
    expect(ok.status).toBe(200);
  });

  it('fails closed with 503 on a cold revocation store and reuses a warm cache', async () => {
    const unavailable = new MemoryObjectStore({ available: false });
    const cold = await makeHarness({ store: unavailable });
    const coldResponse = await login(cold);
    expect(coldResponse.status).toBe(503);
    expect(setCookie(coldResponse)).toBe('');
    expect((await coldResponse.json()).error).toBe('revocation-unavailable');

    const store = new MemoryObjectStore();
    await store.put(
      '_auth/revoked.json',
      new TextEncoder().encode(JSON.stringify({ revoked: [] })),
      { contentType: 'application/json' }
    );
    const warm = await makeHarness({ store });
    expect((await login(warm)).status).toBe(200);
    store.setAvailable(false);
    // Still inside the 5 minute revocation TTL: the warm cache is used and no
    // storage read is attempted.
    warm.clock.now += 10;
    expect((await login(warm)).status).toBe(200);
    // After TTL expiry a failed read is a cold cache: fail closed.
    warm.clock.now += 300;
    const expired = await login(warm);
    expect(expired.status).toBe(503);
    expect(setCookie(expired)).toBe('');
  });

  it('rejects malformed revocation state and supports disabling local revocation', async () => {
    const malformedStore = new MemoryObjectStore();
    await malformedStore.put(
      '_auth/revoked.json',
      new TextEncoder().encode('not json'),
      { contentType: 'application/json' }
    );
    const malformed = await makeHarness({ store: malformedStore });
    const malformedResponse = await login(malformed);
    expect(malformedResponse.status).toBe(503);

    const store = new MemoryObjectStore();
    const jti = '0123456789abcdef';
    await store.put(
      '_auth/revoked.json',
      new TextEncoder().encode(JSON.stringify({ revoked: [jti] })),
      { contentType: 'application/json' }
    );
    const disabled = await makeHarness({
      store,
      certificateOptions: { jti },
      methodOptions: { revocationCheck: false }
    });
    expect((await login(disabled)).status).toBe(200);
  });

  it('pins the certificate issuer when configured', async () => {
    const harness = await makeHarness({ methodOptions: { expectedIssuer: 'other-ca' } });
    const response = await login(harness);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('certificate-invalid');
  });

  it('refuses same-origin with Veilgate certificate credentials when resources may execute scripts', async () => {
    const ca = await makeKeys();
    const sessionKeys = await makeKeys();
    const method = new VeilgateCertificateLoginMethod({ caPublicKey: ca.publicSpki });
    expect(() =>
      createAuthRuntime({
        config: makeConfig('same-origin'),
        login: method,
        signingKey: sessionKeys.privateKey,
        authReader: new MemoryObjectStore(),
        authWriter: new MemoryObjectStore()
      })
    ).toThrow();

    const sameOriginNoScripts = makeConfig('same-origin', 'main-callback', {
      resourcesMayExecuteScripts: false
    });
    expect(() =>
      createAuthRuntime({
        config: sameOriginNoScripts,
        login: method,
        signingKey: sessionKeys.privateKey,
        authReader: new MemoryObjectStore(),
        authWriter: new MemoryObjectStore()
      })
    ).not.toThrow();
  });
});
