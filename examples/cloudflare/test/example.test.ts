import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  importSigningKey,
  signEd25519,
  toBase64Url,
  utf8Encode,
  type CliIO
} from '@veilgate/core';
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';
import {
  parseEnvFile,
  publishRevokedList,
  run as runOps,
  uploadDirectory
} from '@veilgate/ops-cli';
import { createFakeOss } from '../../../packages/storage-aliyun-oss/test/fake-oss.js';
import { createExampleGateway } from '../src/gateway.js';

const MAIN_HOST = 'www.example.com';
const AUTH_HOST = 'auth.example.com';
const OSS = {
  OSS_REGION: 'oss-cn-shanghai',
  OSS_BUCKET: 'veilgate-example-bucket',
  OSS_ACCESS_KEY_ID: 'test-ak',
  OSS_ACCESS_KEY_SECRET: 'test-sk'
};

function makeIO(cwd: string, env: Record<string, string | undefined> = {}): CliIO & {
  outLines: string[];
} {
  const outLines: string[] = [];
  return {
    cwd,
    env,
    now: () => Math.floor(Date.now() / 1000),
    out: (line) => outLines.push(line),
    err: (line) => outLines.push(line),
    outLines
  };
}

function bindingsFromEnv(text: string): Record<string, string> {
  const parsed = parseEnvFile(text);
  return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value && !value.startsWith('<')));
}

async function request(
  handler: ReturnType<typeof createExampleGateway>,
  env: Record<string, unknown>,
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Response> {
  return await handler({
    request: new Request(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body
    }),
    env,
    waitUntil: () => undefined
  });
}

describe('Cloudflare Pages + Aliyun OSS + certificate login example', () => {
  it('runs the full config-only deployment flow against a signed fake OSS', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'veilgate-cf-example-'));
    try {
      const stateDir = join(cwd, 'state');
      const io = makeIO(cwd, OSS);
      expect(await runOps(['init', '--state-dir', stateDir], io)).toBe(0);
      expect(await runOps(['cert', 'issue', '--sub', 'alice', '--state-dir', stateDir], io)).toBe(0);
      const privateLine = io.outLines.find((line) => line.startsWith('user private key'))!;
      const certLine = io.outLines.find((line) => line.startsWith('certificate (import'))!;
      const userPrivatePath = privateLine.split(': ')[1] as string;
      const userCertPath = certLine.split(': ')[1] as string;
      const certificate = (await readFile(userCertPath, 'utf8')).trim();
      const payload = JSON.parse(
        Buffer.from(certificate.split('.')[1]!, 'base64url').toString('utf8')
      ) as { jti: string };

      expect(
        await runOps(
          [
            'env', 'export',
            '--state-dir', stateDir,
            '--public-host', MAIN_HOST,
            '--auth-host', AUTH_HOST,
            '--site-cache-policy', 'revalidate',
            '--site-etag', 'content'
          ],
          io
        )
      ).toBe(0);

      const authEnv = bindingsFromEnv(await readFile(join(stateDir, 'env', 'auth.env'), 'utf8'));
      const mainEnv = bindingsFromEnv(await readFile(join(stateDir, 'env', 'main.env'), 'utf8'));
      // Cloudflare Pages env values never contain an empty string.
      for (const env of [authEnv, mainEnv]) {
        for (const [key, value] of Object.entries(env)) {
          if (value === '') delete env[key];
        }
      }

      const fakeOss = createFakeOss({
        bucket: OSS.OSS_BUCKET,
        region: 'cn-shanghai',
        credentials: {
          accessKeyId: OSS.OSS_ACCESS_KEY_ID,
          accessKeySecret: OSS.OSS_ACCESS_KEY_SECRET
        }
      });
      const ossFactory = () =>
        createAliyunOssObjectStore({
          region: OSS.OSS_REGION,
          bucket: OSS.OSS_BUCKET,
          credentials: {
            accessKeyId: OSS.OSS_ACCESS_KEY_ID,
            accessKeySecret: OSS.OSS_ACCESS_KEY_SECRET
          },
          fetchImpl: fakeOss.fetch
        });
      const authStore = ossFactory();
      const siteStore = ossFactory();

      // Data upload through ops-cli, using the same signed OSS adapter.
      const siteDir = join(cwd, 'files');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(siteDir, { recursive: true });
      await writeFile(join(siteDir, 'index.html'), '<h1>protected from OSS</h1>');
      await writeFile(join(siteDir, 'style.css'), 'body{color:red}');
      await uploadDirectory(siteStore, { dir: 'files', prefix: 'site/' }, makeIO(cwd, OSS));
      expect(fakeOss.objects.has('site/index.html')).toBe(true);
      expect(fakeOss.objects.has('site/style.css')).toBe(true);
      expect(fakeOss.signatureFailures).toBe(0);

      let authGateway = createExampleGateway({
        env: authEnv,
        authStore,
        siteStore,
        fetch: fakeOss.fetch,
        cache: null,
        log: () => undefined
      });
      const mainGateway = createExampleGateway({
        env: mainEnv,
        siteStore,
        cache: null,
        log: () => undefined,
        // Route the main-origin bridge's server-to-server exchange to the auth app.
        fetch: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.url);
          if (url.host === AUTH_HOST) {
            const request = input instanceof Request ? input : new Request(url, init);
            return await authGateway({ request, env: authEnv });
          }
          return await fakeOss.fetch(input, init);
        }
      });

      // 1. Unauthenticated gate returns a byte-identical 404 and reads no OSS object.
      const before = fakeOss.requests.length;
      const missing = await request(mainGateway, mainEnv, `https://${MAIN_HOST}/`);
      const missingDeep = await request(mainGateway, mainEnv, `https://${MAIN_HOST}/nope.txt`);
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe(await missingDeep.text());
      expect(fakeOss.requests.length).toBe(before);

      // 2. .pages.dev preview host is blocked by the platform adapter.
      expect((await request(mainGateway, mainEnv, 'https://demo.pages.dev/')).status).toBe(404);

      // 3. Auth origin root redirects to the built-in certificate panel.
      const root = await request(authGateway, authEnv, `https://${AUTH_HOST}/`);
      expect(root.status).toBe(302);
      expect(root.headers.get('location')).toBe('/_auth/');
      const panel = await request(authGateway, authEnv, `https://${AUTH_HOST}/_auth/`);
      expect(panel.status).toBe(200);
      expect(panel.headers.get('content-type')).toContain('text/html');

      // 4. Certificate login with fresh holder proof.
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = toBase64Url(
        await signEd25519(
          await importSigningKey(await readFile(userPrivatePath, 'utf8')),
          utf8Encode(`${timestamp}|${AUTH_HOST}`)
        )
      );
      const verify = await request(authGateway, authEnv, `https://${AUTH_HOST}/_auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          certificate,
          timestamp,
          host: AUTH_HOST,
          signature,
          next: `https://${MAIN_HOST}/`
        })
      });
      expect(verify.status).toBe(200);
      const { loginCode } = (await verify.json()) as { loginCode: string };
      expect(loginCode).toBeTruthy();

      // 5. Main callback exchanges the code via the auth origin and sets a host-only cookie.
      const complete = await request(
        mainGateway,
        mainEnv,
        `https://${MAIN_HOST}/_auth/complete?code=${encodeURIComponent(loginCode)}`
      );
      expect(complete.status).toBe(200);
      const cookie = complete.headers.get('set-cookie') ?? '';
      expect(cookie).toContain('__Host-veilgate_session=');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).not.toContain('Domain=');

      // 6. Authenticated access serves the OSS-backed protected site.
      const page = await request(mainGateway, mainEnv, `https://${MAIN_HOST}/`, {
        headers: { cookie: cookie.split(';')[0]! }
      });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe('<h1>protected from OSS</h1>');
      const css = await request(mainGateway, mainEnv, `https://${MAIN_HOST}/style.css`, {
        headers: { cookie: cookie.split(';')[0]! }
      });
      expect(css.status).toBe(200);
      expect(css.headers.get('content-type')).toContain('text/css');
      expect(fakeOss.signatureFailures).toBe(0);

      // 7. Revocation published to OSS blocks a subsequent login in a fresh isolate.
      expect(await runOps(['cert', 'revoke', payload.jti, '--state-dir', stateDir], io)).toBe(0);
      await publishRevokedList(authStore, join(stateDir, 'revoked.json'));
      authGateway = createExampleGateway({
        env: authEnv,
        authStore,
        siteStore,
        fetch: fakeOss.fetch,
        cache: null,
        log: () => undefined
      });
      const revokedTimestamp = Math.floor(Date.now() / 1000);
      const revokedProof = toBase64Url(
        await signEd25519(
          await importSigningKey(await readFile(userPrivatePath, 'utf8')),
          utf8Encode(`${revokedTimestamp}|${AUTH_HOST}`)
        )
      );
      const revoked = await request(authGateway, authEnv, `https://${AUTH_HOST}/_auth/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          certificate,
          timestamp: revokedTimestamp,
          host: AUTH_HOST,
          signature: revokedProof
        })
      });
      expect(revoked.status).toBe(401);
      expect(((await revoked.json()) as { error: string }).error).toBe('certificate-revoked');
      expect(fakeOss.signatureFailures).toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
