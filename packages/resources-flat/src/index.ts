/**
 * Minimal flat-file resource module. It proves the gate and resource-module
 * port work without case/version semantics or a storage-vendor dependency.
 */

import {
  assertResourceKey,
  cacheControlForPolicy,
  decodePath,
  etagModeForResolution,
  type ResourceCachePolicy,
  type ResourceContext,
  type ResourceEtagMode,
  type ResourceModule,
  type Resolution
} from '@veilgate/core';

const DEFAULT_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  wasm: 'application/wasm'
});

export interface FlatFilesModuleOptions {
  name?: string;
  /** URL mount, e.g. `/files`. The router matches it as a path prefix. */
  mount?: string;
  /** Object-key prefix, e.g. `files/`. Must not enter `_auth/`. */
  keyPrefix?: string;
  /**
   * Optional file name served for directory paths, e.g. `index.html`.
   * Without it, a URL that does not name a file is a 404.
   */
  indexFile?: string;
  contentTypes?: Readonly<Record<string, string>>;
  /** Per-resolution cache policy; defaults to the gate's private revalidate policy. */
  cachePolicy?: ResourceCachePolicy;
  /**
   * Per-resolution validator source: `'content'` (default, hash of the served
   * bytes), `'stored'` (trust the ObjectStore ETag after core normalization),
   * or `'none'` (no ETag, no 304). See "缓存、ETag 与条件请求" in the root
   * README for short-circuit conditions and fallback rules.
   */
  etag?: ResourceEtagMode;
}

function normaliseKeyPrefix(prefix: string): string {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new Error('FlatFilesModule keyPrefix must be non-empty');
  }
  if (prefix.startsWith('/')) throw new Error('FlatFilesModule keyPrefix must be a logical key prefix');
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

function normaliseIndexFile(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error('FlatFilesModule indexFile must be a single safe file name');
  }
  return value;
}

export class FlatFilesModule implements ResourceModule {
  readonly name: string;
  readonly mounts: readonly string[];
  private readonly mountSegments: readonly string[];
  private readonly keyPrefix: string;
  private readonly indexFile: string | undefined;
  private readonly contentTypes: Readonly<Record<string, string>>;
  private readonly cachePolicy: ResourceCachePolicy | undefined;
  private readonly etag: ResourceEtagMode | undefined;

  constructor(options: FlatFilesModuleOptions = {}) {
    this.name = options.name ?? 'flat-files';
    if (!this.name) throw new Error('FlatFilesModule name must be non-empty');
    const mountRaw = options.mount ?? '/files';
    if (!mountRaw.startsWith('/')) throw new Error('FlatFilesModule mount must start with /');
    const mount = mountRaw.replace(/\/+$/, '') || '/';
    this.mounts = [mount];
    this.mountSegments = decodePath(mount).segments;
    if (this.mountSegments[0] === '_auth') {
      throw new Error('FlatFilesModule mount may not claim the reserved _auth namespace');
    }
    this.keyPrefix = normaliseKeyPrefix(options.keyPrefix ?? 'files/');
    this.indexFile = normaliseIndexFile(options.indexFile);
    assertResourceKey(`${this.keyPrefix}probe`);
    this.contentTypes = { ...DEFAULT_CONTENT_TYPES, ...(options.contentTypes ?? {}) };
    this.cachePolicy = options.cachePolicy;
    if (this.cachePolicy !== undefined) cacheControlForPolicy(this.cachePolicy);
    this.etag = options.etag;
    etagModeForResolution(this.etag);
  }

  async resolve(ctx: ResourceContext): Promise<Resolution> {
    let decoded;
    try {
      decoded = decodePath(ctx.url.pathname);
    } catch {
      return { kind: 'not-found' };
    }
    if (decoded.segments.length < this.mountSegments.length) return { kind: 'not-found' };
    for (let i = 0; i < this.mountSegments.length; i += 1) {
      if (decoded.segments[i] !== this.mountSegments[i]) return { kind: 'not-found' };
    }
    let rest = decoded.segments.slice(this.mountSegments.length);
    if (rest.length === 0 || (decoded.trailingSlash && rest.length > 0)) {
      if (this.indexFile === undefined) {
        // No directory listing: only an explicitly configured index can stand
        // in for a directory request.
        return { kind: 'not-found' };
      }
      rest = [...rest, this.indexFile];
    }
    if (rest.length === 0) {
      return { kind: 'not-found' };
    }
    const key = `${this.keyPrefix}${rest.join('/')}`;
    // The key space is checked here as a module-level defense, and the gate's
    // scoped reader checks it again before any storage access.
    assertResourceKey(key);
    const last = rest[rest.length - 1] as string;
    const dot = last.lastIndexOf('.');
    const extension = dot === -1 ? '' : last.slice(dot + 1).toLowerCase();
    const contentType = extension ? this.contentTypes[extension] : undefined;
    return {
      kind: 'object',
      key,
      ...(contentType !== undefined ? { contentType } : {}),
      ...(this.cachePolicy !== undefined ? { cachePolicy: this.cachePolicy } : {}),
      ...(this.etag !== undefined ? { etag: this.etag } : {})
    };
  }
}
