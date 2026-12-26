import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryObjectStore,
  importSigningKey,
  importVerifyKey
} from '@veilgate/core';
import { parseSigningKey } from '@veilgate/auth';
import { verifyVeilgateCertificate } from '@veilgate/login-cert';
import {
  REVOKED_KEY,
  contentTypeFor,
  parseArgs,
  publishRevokedList,
  run,
  uploadDirectory,
  type CliIO as OpsCliIO
} from '../src/index.js';

const workspaces: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'veilgate-ops-'));
  workspaces.push(dir);
  return dir;
}

function makeIO(cwd: string, env: Record<string, string | undefined> = {}): OpsCliIO & {
  outLines: string[];
  errLines: string[];
} {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    cwd,
    env,
    now: () => Math.floor(Date.now() / 1000),
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
    outLines,
    errLines
  };
}

afterEach(async () => {
  // Workspaces live in platform temp; clean up what was created.
  const { rm } = await import('node:fs/promises');
  for (const dir of workspaces.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('parseArgs', () => {
  it('parses string, boolean and = forms', () => {
    expect(parseArgs(['upload', '--dir=site', '--dry-run', '--prefix', 'site/'])).toEqual({
      positionals: ['upload'],
      flags: { dir: 'site', 'dry-run': true, prefix: 'site/' }
    });
  });

  it('rejects valueless options', () => {
    expect(() => parseArgs(['--dir'])).toThrow(/requires a value/);
    expect(() => parseArgs(['--dry-run=falsex'])).toThrow(/expects true or false/);
  });

  it('ignores a leading -- separator forwarded by pnpm run', () => {
    expect(parseArgs(['--', 'cert', 'issue', '--sub', 'alice'])).toEqual({
      positionals: ['cert', 'issue'],
      flags: { sub: 'alice' }
    });
  });
});

describe('key and certificate lifecycle', () => {
  it('initialises state, issues a verifiable cert, and reuses keys on rerun', async () => {
    const cwd = await makeWorkspace();
    const io = makeIO(cwd);
    expect(await run(['init'], io)).toBe(0);

    const state = join(cwd, '.veilgate-state');
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(join(state, 'ca-private.pem'))).mode & 0o777).toBe(0o600);
    const caPrivate = await readFile(join(state, 'ca-private.pem'), 'utf8');
    const caPublic = await readFile(join(state, 'ca-public.pem'), 'utf8');

    expect(await run(['init'], io)).toBe(0);
    expect(await readFile(join(state, 'ca-private.pem'), 'utf8')).toBe(caPrivate);

    expect(await run(['cert', 'issue', '--sub', 'alice'], io)).toBe(0);
    const certLine = io.outLines.find((line) => line.startsWith('issued: '));
    expect(certLine).toBeDefined();
    const jti = certLine!.slice('issued: '.length, 'issued: '.length + 16);
    expect(jti).toMatch(/^[0-9a-f]{16}$/);

    const certFile = io.outLines.find((line) => line.startsWith('certificate (import'))!;
    const certPath = certFile.split(': ')[1] as string;
    const certText = (await readFile(certPath, 'utf8')).trim();
    const verified = await verifyVeilgateCertificate(certText, caPublic);
    expect(verified.sub).toBe('alice');
    expect(verified.jti).toBe(jti);

    expect(await run(['cert', 'verify', certPath], io)).toBe(0);
    expect(await run(['cert', 'list'], io)).toBe(0);
    expect(io.outLines.at(-1)).toContain('VALID');

    expect(await run(['cert', 'revoke', jti], io)).toBe(0);
    expect(await run(['cert', 'list'], io)).toBe(0);
    expect(io.outLines.at(-1)).toContain('REVOKED');

    const store = new MemoryObjectStore();
    expect(await publishRevokedList(store, join(state, 'revoked.json'))).toBe(1);
    const stored = await store.get(REVOKED_KEY);
    expect(JSON.parse(new TextDecoder().decode(stored.body))).toEqual({ revoked: [jti] });
    await expect(
      verifyVeilgateCertificate(certText, caPublic, { revoked: [jti] })
    ).rejects.toMatchObject({ code: 'revoked' });
  });

  it('refuses to overwrite a CA public key when its private key is missing', async () => {
    const cwd = await makeWorkspace();
    const io = makeIO(cwd);
    expect(await run(['init'], io)).toBe(0);
    const { unlink } = await import('node:fs/promises');
    await unlink(join(cwd, '.veilgate-state', 'ca-private.pem'));
    expect(await run(['init'], io)).toBe(1);
    expect(io.errLines.at(-1)).toContain('missing-private-key');
  });
});

describe('state containment and env export', () => {
  it('requires explicit opt-in for a state dir outside the workspace', async () => {
    const cwd = await makeWorkspace();
    const external = await mkdtemp(join(tmpdir(), 'veilgate-external-'));
    workspaces.push(external);
    const io = makeIO(cwd);

    expect(await run(['init', '--state-dir', external], io)).toBe(1);
    expect(io.errLines.at(-1)).toContain('external-state-requires-opt-in');
    expect(await run(['init', '--state-dir', external, '--allow-external-state'], io)).toBe(0);
  });

  it('exports separated auth.env and main.env with usable key material', async () => {
    const cwd = await makeWorkspace();
    const io = makeIO(cwd, {
      OSS_REGION: 'oss-cn-shanghai',
      OSS_BUCKET: 'demo-bucket',
      OSS_ACCESS_KEY_ID: 'ak',
      OSS_ACCESS_KEY_SECRET: 'sk'
    });
    expect(await run(['init'], io)).toBe(0);
    expect(
      await run(
        ['env', 'export', '--public-host', 'www.example.com', '--auth-host', 'auth.example.com'],
        io
      )
    ).toBe(0);

    const envDir = join(cwd, '.veilgate-state', 'env');
    expect((await stat(join(envDir, 'auth.env'))).mode & 0o777).toBe(0o600);
    const authEnv = await readFile(join(envDir, 'auth.env'), 'utf8');
    const mainEnv = await readFile(join(envDir, 'main.env'), 'utf8');

    expect(authEnv).toContain('SESSION_SIGNING_KEY=');
    expect(authEnv).toContain('VEILGATE_CA_PUBLIC_KEY=');
    expect(authEnv).not.toContain('SESSION_VERIFY_KEYS=');
    expect(authEnv).not.toContain('-----BEGIN PRIVATE KEY-----');

    expect(mainEnv).toContain('SESSION_VERIFY_KEYS=');
    expect(mainEnv).not.toContain('SESSION_SIGNING_KEY=');
    expect(mainEnv).not.toContain('VEILGATE_CA_PUBLIC_KEY=');
    expect(mainEnv).toContain('SITE_KEY_PREFIX=site/');
    expect(mainEnv).toContain('AUTH_BRIDGE_CREDENTIAL=');

    const signing = parseSigningKey(
      /SESSION_SIGNING_KEY=(.+)/.exec(authEnv)![1]!.trim()
    );
    expect(signing).toBeDefined();
    await expect(importSigningKey(signing!.key)).resolves.toBeDefined();
    const verifyValue = /SESSION_VERIFY_KEYS=(.+)/.exec(mainEnv)![1]!.trim();
    await expect(importVerifyKey(verifyValue)).resolves.toBeDefined();
  });

  it('reads PUBLIC_HOST/AUTH_HOST/SITE_* from --oss-env and lets flags override', async () => {
    const cwd = await makeWorkspace();
    await writeFile(
      join(cwd, 'oss.env'),
      [
        'OSS_REGION=oss-cn-shanghai',
        'OSS_BUCKET=demo-bucket',
        'OSS_ACCESS_KEY_ID=ak',
        'OSS_ACCESS_KEY_SECRET=sk',
        'PUBLIC_HOST=www.example.com',
        'AUTH_HOST=auth.example.com',
        'SITE_ETAG=stored'
      ].join('\n') + '\n'
    );
    const io = makeIO(cwd);
    expect(await run(['init'], io)).toBe(0);
    expect(await run(['env', 'export', '--oss-env', './oss.env'], io)).toBe(0);

    const envDir = join(cwd, '.veilgate-state', 'env');
    const authEnv = await readFile(join(envDir, 'auth.env'), 'utf8');
    const mainEnv = await readFile(join(envDir, 'main.env'), 'utf8');
    expect(authEnv).toContain('PUBLIC_HOST=www.example.com');
    expect(authEnv).toContain('AUTH_HOST=auth.example.com');
    expect(mainEnv).toContain('SITE_ETAG=stored');

    expect(
      await run(
        ['env', 'export', '--oss-env', './oss.env', '--public-host', 'other.example.com', '--site-etag', 'none'],
        io
      )
    ).toBe(0);
    expect(await readFile(join(envDir, 'auth.env'), 'utf8')).toContain('PUBLIC_HOST=other.example.com');
    expect(await readFile(join(envDir, 'main.env'), 'utf8')).toContain('SITE_ETAG=none');
  });
});

describe('OSS upload', () => {
  it('uploads local files under a resource prefix and removes stale objects', async () => {
    const cwd = await makeWorkspace();
    const site = join(cwd, 'site');
    await mkdir(join(site, 'sub'), { recursive: true });
    await writeFile(join(site, 'index.html'), '<h1>hello</h1>');
    await writeFile(join(site, 'sub', 'style.css'), 'body{}');
    await writeFile(join(site, '.hidden'), 'secret');

    const store = new MemoryObjectStore({
      initial: { 'site/gone.txt': { body: 'old', contentType: 'text/plain' } }
    });
    const io = makeIO(cwd);
    const dry = await uploadDirectory(store, { dir: 'site', dryRun: true }, io);
    expect(dry.uploaded).toEqual(['site/index.html', 'site/sub/style.css']);
    expect(store.readCount).toBe(0);

    const result = await uploadDirectory(
      store,
      { dir: 'site', deleteStale: true },
      io
    );
    expect(result.uploaded).toEqual(['site/index.html', 'site/sub/style.css']);
    expect(result.deleted).toEqual(['site/gone.txt']);
    expect((await store.get('site/index.html')).contentType).toBe('text/html; charset=utf-8');
    expect((await store.get('site/sub/style.css')).contentType).toBe('text/css; charset=utf-8');
    await expect(store.get('site/.hidden')).rejects.toMatchObject({ name: 'ObjectNotFoundError' });
    expect(contentTypeFor('a.png')).toBe('image/png');
  });

  it('refuses to upload into the reserved _auth namespace', async () => {
    const cwd = await makeWorkspace();
    await mkdir(join(cwd, 'site'));
    await writeFile(join(cwd, 'site', 'index.html'), 'hi');
    const io = makeIO(cwd);
    await expect(
      uploadDirectory(new MemoryObjectStore(), { dir: 'site', prefix: '_auth/' }, io)
    ).rejects.toMatchObject({ name: 'ReservedKeyError' });
  });
});
