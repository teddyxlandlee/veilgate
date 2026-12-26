/** Resource-module port, router, and resolution validation helpers. */

import { decodePath } from './classify.js';
import type { DeploymentConfig } from './config.js';
import type { ResourceCachePolicy, ResourceEtagMode } from './cache.js';
import type { SessionClaims } from './session.js';
import {
  assertResourceKey,
  type ObjectReader
} from './storage.js';

export type Resolution =
  | { kind: 'not-found' }
  | { kind: 'redirect'; location: string }
  | {
      kind: 'object';
      key: string;
      contentType?: string;
      download?: string;
      cachePolicy?: ResourceCachePolicy;
      /** Default `content`; `stored` opts into the adapter's ETag, `none` disables 304. */
      etag?: ResourceEtagMode;
      /** Reserved for a future post-auth object cache; the gate ignores it today. */
      cacheKey?: string;
    }
  | {
      kind: 'synthetic';
      body: Uint8Array | string;
      contentType: string;
      cachePolicy?: ResourceCachePolicy;
      /** Synthetic bodies have no stored ETag; `stored` falls back to content hashing. */
      etag?: ResourceEtagMode;
      /** Reserved for a future post-auth object cache; the gate ignores it today. */
      cacheKey?: string;
    };

export interface ResourceContext {
  request: Request;
  url: URL;
  session: SessionClaims;
  reader: ObjectReader;
  now: number;
}

export interface ResourceModule {
  readonly name: string;
  readonly mounts: readonly string[];
  resolve(ctx: ResourceContext): Promise<Resolution>;
}

function normaliseMount(mount: string): string {
  if (typeof mount !== 'string' || !mount.startsWith('/')) {
    throw new Error(`resource mount must start with /: ${JSON.stringify(mount)}`);
  }
  if (mount.includes('?') || mount.includes('#') || mount.includes('\\') || mount.includes('\0')) {
    throw new Error(`resource mount contains a forbidden character: ${JSON.stringify(mount)}`);
  }
  const decoded = decodePath(mount);
  if (decoded.segments[0] === '_auth') {
    throw new Error('resource mount may not claim the reserved _auth namespace');
  }
  const withoutTrailing = mount.replace(/\/+$/, '');
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function decodedCanonicalPath(pathname: string): string | null {
  try {
    const decoded = decodePath(pathname);
    const base = `/${decoded.segments.join('/')}`;
    return decoded.trailingSlash && base !== '/' ? `${base}/` : base;
  } catch {
    return null;
  }
}

/**
 * Route by the longest matching mount; ties use module/declaration order.
 * Mounts are validated at construction time so `_auth` can never be handed to a
 * resource module even by a misconfiguration.
 */
export class ResourceRouter {
  private readonly routes: Array<{ mount: string; module: ResourceModule; index: number }>;

  constructor(modules: readonly ResourceModule[]) {
    const routes: Array<{ mount: string; module: ResourceModule; index: number }> = [];
    let index = 0;
    for (const module of modules) {
      if (!module || typeof module.name !== 'string' || module.name.length === 0) {
        throw new Error('resource module must have a non-empty name');
      }
      if (!Array.isArray(module.mounts)) throw new Error('resource module mounts must be an array');
      for (const rawMount of module.mounts) {
        const mount = normaliseMount(rawMount);
        routes.push({ mount, module, index });
        index += 1;
      }
    }
    routes.sort((a, b) => b.mount.length - a.mount.length || a.index - b.index);
    this.routes = routes;
  }

  async resolve(ctx: ResourceContext): Promise<Resolution> {
    const pathname = decodedCanonicalPath(ctx.url.pathname);
    if (pathname === null) return { kind: 'not-found' };
    for (const route of this.routes) {
      const matches =
        route.mount === '/' ||
        pathname === route.mount ||
        pathname.startsWith(`${route.mount}/`);
      if (matches) return route.module.resolve(ctx);
    }
    return { kind: 'not-found' };
  }
}

/** Return a same-origin redirect target, or `null` when the module's value is unsafe. */
export function validateRedirectLocation(location: unknown): string | null {
  if (typeof location !== 'string') return null;
  if (location.length === 0 || location.length > 4096) return null;
  if (!location.startsWith('/') || location.startsWith('//')) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(location)) return null;
  let parsed: URL;
  try {
    parsed = new URL(location, 'https://veilgate.invalid');
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://veilgate.invalid') return null;
  if (parsed.username || parsed.password) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Resource CSP. The default allows scripts because resources are unrestricted. */
export function resourceContentSecurityPolicy(config: DeploymentConfig): string {
  if (!config.resourcesMayExecuteScripts) {
    return "default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  }
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ');
}

/** Sanitise a download filename and build a safe Content-Disposition. */
export function buildContentDisposition(filename: string): string | null {
  if (typeof filename !== 'string') return null;
  const cleaned = filename
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '_')
    .trim();
  if (!cleaned) return null;
  const ascii = cleaned
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function validateContentType(value: unknown, fallback = 'application/octet-stream'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return fallback;
  if (/[\r\n\u0000]/.test(value)) return fallback;
  return value;
}

export function validateResourceKeyForGate(key: unknown): string {
  if (typeof key !== 'string') throw new Error('resource key must be a string');
  assertResourceKey(key);
  return key;
}
