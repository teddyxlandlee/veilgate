/**
 * Thin Cloudflare Pages Functions / Workers adapter.
 *
 * The same core `handle()` runs behind a catch-all Pages Function. Platform
 * bindings stay in `context.env`; only string configuration is exposed through
 * the core env view, while `bindings` lets an assembly layer construct an R2
 * or KV-backed store. CDN cache headers are added only here.
 */

import {
  handle,
  type CacheLike,
  type RuntimeContext
} from '@veilgate/core';

export interface PlatformServices {
  bindings: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string | undefined>>;
  readEnv(name: string): string | undefined;
  /** Platform preview/deploy suffixes that must never serve anything. */
  previewHostSuffixes: readonly string[];
  fetch: typeof fetch;
  /** Seconds. */
  now: () => number;
  cache: CacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  log: RuntimeContext['log'];
}

export interface CloudflarePagesContextLike {
  request: Request;
  env: Readonly<Record<string, unknown>>;
  waitUntil?: (promise: Promise<unknown>) => void;
  next?: () => Promise<Response>;
  [key: string]: unknown;
}

export interface CloudflarePagesOptions {
  createContext: (
    platform: PlatformServices
  ) => RuntimeContext | Promise<RuntimeContext>;
  /** Test/local override of bindings. When set, context.env is not consulted. */
  env?: Readonly<Record<string, unknown>>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Undefined means "try caches.default"; null disables caching. */
  cache?: CacheLike | null;
  log?: RuntimeContext['log'];
  /** Defaults to ['.pages.dev']; supplied to deployment config validation. */
  previewHostSuffixes?: readonly string[];
}

export const CLOUDFLARE_PREVIEW_HOST_SUFFIXES: readonly string[] = Object.freeze(['.pages.dev']);

export type CloudflarePagesHandler = (
  context: CloudflarePagesContextLike
) => Promise<Response>;

function defaultLog(
  event: string,
  fields?: Record<string, string | number | boolean | undefined>
): void {
  const suffix = fields
    ? Object.entries(fields)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ')
    : '';
  console.log(`[veilgate] event=${event}${suffix ? ` ${suffix}` : ''}`);
}

function marksNoStore(cacheControl: string | null): boolean {
  if (!cacheControl) return false;
  const value = cacheControl.toLowerCase();
  return value.includes('no-store') || value.split(',').some((part) => part.trim().startsWith('private'));
}

function withPlatformHeaders(response: Response): Response {
  if (!marksNoStore(response.headers.get('cache-control'))) return response;
  const headers = new Headers(response.headers);
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function defaultCache(): Promise<CacheLike | null> {
  try {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    return cache ? (cache as unknown as CacheLike) : null;
  } catch {
    return null;
  }
}

function stringEnv(bindings: Readonly<Record<string, unknown>>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(bindings)) {
    if (typeof value === 'string') out[name] = value === '' ? undefined : value;
  }
  return out;
}

/**
 * Create a Cloudflare Pages Function. Export it as `onRequest` from
 * `functions/[[path]].ts` (or bind the Worker fetch handler with a Request).
 */
export function createCloudflarePagesFunction(
  options: CloudflarePagesOptions
): CloudflarePagesHandler {
  return async function cloudflarePagesFunction(
    context: CloudflarePagesContextLike
  ): Promise<Response> {
    const bindings = options.env ?? context.env ?? {};
    const env = stringEnv(bindings);
    const readEnv = (name: string): string | undefined => {
      const value = bindings[name];
      if (typeof value !== 'string' || value === '') return undefined;
      return value;
    };
    const cache: CacheLike | null =
      'cache' in options ? (options.cache ?? null) : await defaultCache();
    const waitUntilSource = context.waitUntil;
    const services: PlatformServices = {
      bindings,
      env,
      readEnv,
      previewHostSuffixes: options.previewHostSuffixes ?? CLOUDFLARE_PREVIEW_HOST_SUFFIXES,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      now: options.now ?? (() => Math.floor(Date.now() / 1000)),
      cache,
      ...(typeof waitUntilSource === 'function'
        ? {
            waitUntil: (promise: Promise<unknown>) =>
              (context as CloudflarePagesContextLike).waitUntil?.(promise)
          }
        : {}),
      log: options.log ?? defaultLog
    };
    const runtimeContext = await options.createContext(services);
    return withPlatformHeaders(await handle(context.request, runtimeContext));
  };
}

/** Worker-style helper: keeps only the thin request→Response mapping. */
export function createCloudflareWorkerHandler(
  options: CloudflarePagesOptions
): (request: Request, env?: Readonly<Record<string, unknown>>) => Promise<Response> {
  const pages = createCloudflarePagesFunction(options);
  return async (request, env = {}) =>
    pages({
      request,
      env: options.env ?? env
    });
}

export { withPlatformHeaders, marksNoStore };
export * from './r2.js';
