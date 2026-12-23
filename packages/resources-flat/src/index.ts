/**
 * Minimal flat-file resource module. It proves the gate and resource-module
 * port work without case/version semantics or a storage-vendor dependency.
 */

import {
  assertResourceKey,
  decodePath,
  type ResourceContext,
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
  contentTypes?: Readonly<Record<string, string>>;
}

function normaliseKeyPrefix(prefix: string): string {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new Error('FlatFilesModule keyPrefix must be non-empty');
  }
  if (prefix.startsWith('/')) throw new Error('FlatFilesModule keyPrefix must be a logical key prefix');
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

export class FlatFilesModule implements ResourceModule {
  readonly name: string;
  readonly mounts: readonly string[];
  private readonly mountSegments: readonly string[];
  private readonly keyPrefix: string;
  private readonly contentTypes: Readonly<Record<string, string>>;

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
    assertResourceKey(`${this.keyPrefix}probe`);
    this.contentTypes = { ...DEFAULT_CONTENT_TYPES, ...(options.contentTypes ?? {}) };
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
    const rest = decoded.segments.slice(this.mountSegments.length);
    if (rest.length === 0) {
      // No directory index or listing in the baseline module.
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
      ...(contentType !== undefined ? { contentType } : {})
    };
  }
}
