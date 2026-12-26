import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function files(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function source(path: string): string {
  return readFileSync(path, 'utf8');
}

function allSources(packageDirectory: string): string {
  return files(resolve(root, packageDirectory, 'src'))
    .map((path) => source(path))
    .join('\n');
}

function imports(text: string): string[] {
  return [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1] as string);
}

describe('Veilgate architecture boundaries', () => {
  it('keeps core independent of platforms, storage vendors, and optional modules', () => {
    const text = allSources('packages/core');
    const specs = imports(text);
    expect(specs.every((spec) => spec.startsWith('./') || spec.startsWith('../') || spec === '@veilgate/core')).toBe(true);
    expect(text).not.toMatch(/netlify|cloudflare|aliyun|resources-case|OSS_/i);
    expect(text).not.toMatch(/veilgate-cert|VEILGATE-CERT|veilgate-ca/i);
    expect(text).not.toContain('cases/');
    expect(text).not.toContain('_meta.json');
    expect(text).not.toMatch(/from\s+['"]@veilgate\/(auth|resources-flat|platform|login-cert)/);
  });

  it('keeps the gate free of signing secrets, login verifiers, and auth storage', () => {
    const gate = source(resolve(root, 'packages/core/src/gate.ts'));
    expect(gate).not.toMatch(/signingKey|SESSION_SIGNING_KEY|CA_PUBLIC_KEY|caPublicKey|loginVerifier|makeAuthReader/);
    expect(gate).not.toMatch(/from\s+['"]@veilgate\/auth/);
  });

  it('makes the auth module the only place that names the session signing secret', () => {
    const packages = [
      'core',
      'resources-flat',
      'platform-netlify',
      'platform-cloudflare',
      'storage-aliyun-oss',
      'login-cert'
    ];
    for (const pkg of packages) {
      const text = allSources(`packages/${pkg}`);
      expect(text, pkg).not.toContain('SESSION_SIGNING_KEY');
    }
    const auth = allSources('packages/auth');
    expect(auth).toContain('SESSION_SIGNING_KEY');
    const bridge = source(resolve(root, 'packages/auth/src/bridge.ts'));
    expect(bridge).not.toContain('signingKey');
    expect(bridge).not.toContain('SESSION_SIGNING_KEY');
    expect(bridge).not.toMatch(/caPublicKey|CA_PUBLIC_KEY/);
  });

  it('keeps core environment/platform access out of the core runtime', () => {
    const text = allSources('packages/core');
    expect(text).not.toContain('process.env');
    expect(text).not.toContain('Deno.env');
    expect(text).not.toContain('Netlify.env');
    expect(text).not.toContain('caches.default');
    expect(text).not.toContain('caches.open');
  });

  it('never emits a public cache directive for protected responses', () => {
    const gate = source(resolve(root, 'packages/core/src/gate.ts'));
    const cache = source(resolve(root, 'packages/core/src/cache.ts'));
    const notFound = source(resolve(root, 'packages/core/src/notfound.ts'));
    for (const text of [gate, cache, notFound]) {
      expect(text).not.toMatch(/['"]public(?:,|['"])/);
      expect(text).not.toMatch(/Cache-Control[^'\n]*public/i);
    }
    expect(gate).toContain('Vary');
    expect(cache).toContain('private, no-cache');
  });

  it('derives the unified 404 only from deployment config', () => {
    const notFound = source(resolve(root, 'packages/core/src/notfound.ts'));
    expect(notFound).not.toMatch(/request\.(url|headers|method)|headers\.get|new URL|Cookie/);
    expect(notFound).toContain('config: DeploymentConfig');
  });

  it('keeps platform adapters as thin core consumers', () => {
    for (const pkg of ['platform-netlify', 'platform-cloudflare']) {
      const text = allSources(`packages/${pkg}`);
      const specs = imports(text);
      const external = specs.filter((spec) => !spec.startsWith('.'));
      expect(new Set(external), pkg).toEqual(new Set(['@veilgate/core']));
      expect(text).not.toContain('SESSION_SIGNING_KEY');
      expect(text).not.toContain('createAuthRuntime');
      expect(text).not.toContain('createAuthBridge');
    }
  });

  it('keeps the Aliyun OSS adapter free of SDKs, Node built-ins, and platform code', () => {
    const text = allSources('packages/storage-aliyun-oss');
    const specs = imports(text);
    const external = specs.filter((spec) => !spec.startsWith('.'));
    expect(new Set(external)).toEqual(new Set(['@veilgate/core']));
    expect(text).not.toMatch(/from\s+['"]node:/);
    expect(text).not.toMatch(/\bali-oss\b|platform-netlify|platform-cloudflare/);
    expect(text).not.toContain('process.env');
    expect(text).not.toContain('Deno.env');
    expect(text).not.toContain('Netlify.env');
    expect(text).not.toContain('caches.default');
    expect(text).not.toContain('caches.open');
  });

  it('declares the intended dependency direction in package manifests', () => {
    const manifests = Object.fromEntries(
      [
        'core',
        'auth',
        'resources-flat',
        'login-cert',
        'platform-netlify',
        'platform-cloudflare',
        'storage-aliyun-oss',
        'example-runtime'
      ].map(
        (pkg) => [
          pkg,
          JSON.parse(source(resolve(root, `packages/${pkg}/package.json`))) as {
            dependencies?: Record<string, string>;
          }
        ]
      )
    );
    expect(manifests.core.dependencies ?? {}).toEqual({});
    expect(manifests.auth.dependencies).toEqual({ '@veilgate/core': 'workspace:*' });
    expect(manifests['resources-flat'].dependencies).toEqual({ '@veilgate/core': 'workspace:*' });
    expect(manifests['platform-netlify'].dependencies).toEqual({ '@veilgate/core': 'workspace:*' });
    expect(manifests['platform-cloudflare'].dependencies).toEqual({ '@veilgate/core': 'workspace:*' });
    expect(manifests['storage-aliyun-oss'].dependencies).toEqual({
      '@veilgate/core': 'workspace:*'
    });
    expect(manifests['login-cert'].dependencies).toEqual({
      '@veilgate/auth': 'workspace:*',
      '@veilgate/core': 'workspace:*'
    });
    expect(manifests['example-runtime'].dependencies).toEqual({
      '@veilgate/auth': 'workspace:*',
      '@veilgate/core': 'workspace:*',
      '@veilgate/login-cert': 'workspace:*',
      '@veilgate/resources-flat': 'workspace:*',
      '@veilgate/storage-aliyun-oss': 'workspace:*'
    });
  });

  it('keeps the shared example runtime independent of platform adapters', () => {
    const text = allSources('packages/example-runtime');
    const specs = imports(text);
    expect(specs.every((spec) => spec.startsWith('.') || spec.startsWith('@veilgate/'))).toBe(true);
    expect(text).not.toMatch(/@veilgate\/platform-/);
  });

  it('serves panel assets from the auth module and does not rely on platform publish', () => {
    const auth = allSources('packages/auth');
    expect(auth).toContain('PANEL_ASSETS');
    expect(auth).toContain('servePanelAsset');
    expect(auth).toContain("content-security-policy");
    const panel = source(resolve(root, 'packages/auth/panel/index.html'));
    expect(panel).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(panel).not.toContain('style=');
    const app = source(resolve(root, 'packages/auth/panel/app.js'));
    expect(app).not.toContain('innerHTML');
    expect(app).not.toMatch(/\beval\s*\(/);
    expect(app).not.toContain('localStorage');
    expect(app).not.toContain('sessionStorage');
  });

  it('checks resource modules for _auth mount reservations', () => {
    const flat = source(resolve(root, 'packages/resources-flat/src/index.ts'));
    const router = source(resolve(root, 'packages/core/src/resource.ts'));
    expect(flat).toContain("_auth");
    expect(router).toContain("_auth");
    expect(flat).not.toMatch(/mounts:\s*\[\s*['"]\/_auth/);
  });
});
