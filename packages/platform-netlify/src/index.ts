/**
 * Thin Netlify Edge Functions adapter.
 *
 * It maps the platform's env/cache/fetch/waitUntil/response headers to the
 * platform-neutral RuntimeContext and calls the core `handle()`. It contains no
 * authentication or resource-routing logic and never falls through to Netlify
 * static hosting: one catch-all function owns main and auth hosts.
 */

import {
  handle,
  type CacheLike,
  type RuntimeContext
} from '@veilgate/core';

export interface PlatformServices {
  /** Raw platform bindings (Cloudflare) or the string env map (Netlify). */
  bindings: Readonly<Record<string, unknown>>;
  /** String-only env map, with empty values already treated as unset. */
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

export interface NetlifyEdgeContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
  [key: string]: unknown;
}

export interface NetlifyGatewayOptions {
  createContext: (
    platform: PlatformServices
  ) => RuntimeContext | Promise<RuntimeContext>;
  /**
   * Runs after the deployment config and RuntimeContext have been created,
   * but before the core handler. Return a Response to short-circuit the
   * request; return null/undefined to continue normally.
   *
   * This is intended for deployment-specific presentation behavior such as a
   * redirect from the auth host root to the auth panel. It must not be used to
   * bypass the core transport or host policy; use the RuntimeContext config
   * with checkTransport()/roleOfHost() when deciding whether to respond.
   */
  beforeHandle?: (input: {
    request: Request;
    services: PlatformServices;
    runtime: RuntimeContext;
  }) =>
    | Response
    | null
    | undefined
    | Promise<Response | null | undefined>;
  /** Test/local override of the string env map. When set, platform globals are not consulted. */
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Undefined means "try the platform Cache API"; null disables caching. */
  cache?: CacheLike | null;
  log?: RuntimeContext['log'];
  /** Defaults to ['.netlify.app']; supplied to deployment config validation. */
  previewHostSuffixes?: readonly string[];
}

export const NETLIFY_PREVIEW_HOST_SUFFIXES: readonly string[] = Object.freeze(['.netlify.app']);

export type NetlifyEdgeHandler = (
  request: Request,
  context?: NetlifyEdgeContextLike
) => Promise<Response>;

function platformEnvLookup(name: string): string | undefined {
  type Getter = { get(name: string): string | undefined };
  const globals = globalThis as {
    Netlify?: { env?: Getter };
    Deno?: { env?: Getter };
    process?: { env?: Record<string, string | undefined> };
  };
  try {
    const value = globals.Netlify?.env?.get(name);
    if (value !== undefined && value !== '') return value;
  } catch {
    // fall through
  }
  try {
    const value = globals.Deno?.env?.get(name);
    if (value !== undefined && value !== '') return value;
  } catch {
    // permission error: treat as unset
  }
  const value = globals.process?.env?.[name];
  return value === '' ? undefined : value;
}

function readNetlifyEnvRecord(): Record<string, string | undefined> {
  const netlify = (globalThis as { Netlify?: { env?: { toObject?: () => Record<string, string> } } })
    .Netlify;
  try {
    if (netlify?.env?.toObject) {
      const record: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(netlify.env.toObject())) {
        if (value !== '') record[name] = value;
      }
      return record;
    }
  } catch {
    // fall through
  }
  return {};
}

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
  // Values are already restricted by the core/auth logging contract; this
  // function never receives a Cookie, certificate, signature, or key.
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
  headers.set('netlify-cdn-cache-control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function openPlatformCache(services: {
  cache: CacheLike | null;
}): Promise<CacheLike | null> {
  if (services.cache) return services.cache;
  try {
    const cachesGlobal = (globalThis as {
      caches?: { open(name: string): Promise<Cache> };
    }).caches;
    if (!cachesGlobal) return null;
    return (await cachesGlobal.open('veilgate')) as unknown as CacheLike;
  } catch {
    return null;
  }
}

/**
 * Create the Netlify Edge Function entry. Put it behind a single catch-all
 * route (`path = "/*"`) and do not configure a publish/static-panel path.
 */
export function createNetlifyGateway(options: NetlifyGatewayOptions): NetlifyEdgeHandler {
  return async function netlifyGateway(
    request: Request,
    context?: NetlifyEdgeContextLike
  ): Promise<Response> {
    const envOverride = options.env;
    const knownEnv = envOverride ?? readNetlifyEnvRecord();
    const readEnv = (name: string): string | undefined => {
      if (envOverride !== undefined) {
        const value = envOverride[name];
        return value === '' ? undefined : value;
      }
      const value = knownEnv[name];
      if (value !== undefined && value !== '') return value;
      return platformEnvLookup(name);
    };
    const envRecord: Readonly<Record<string, string | undefined>> =
      envOverride !== undefined
        ? envOverride
        : new Proxy(knownEnv, {
            get(_target, property) {
              return typeof property === 'string' ? readEnv(property) : undefined;
            }
          });

    const cache: CacheLike | null =
      'cache' in options
        ? (options.cache ?? null)
        : await openPlatformCache({ cache: null });
    const waitUntilSource = context?.waitUntil;
    const services: PlatformServices = {
      bindings: knownEnv,
      env: envRecord,
      readEnv,
      previewHostSuffixes: options.previewHostSuffixes ?? NETLIFY_PREVIEW_HOST_SUFFIXES,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      now: options.now ?? (() => Math.floor(Date.now() / 1000)),
      cache,
      ...(typeof waitUntilSource === 'function'
        ? {
            waitUntil: (promise: Promise<unknown>) =>
              (context as NetlifyEdgeContextLike).waitUntil?.(promise)
          }
        : {}),
      log: options.log ?? defaultLog
    };
    const runtimeContext = await options.createContext(services);
    if (options.beforeHandle) {
      const early = await options.beforeHandle({
        request,
        services,
        runtime: runtimeContext
      });
      if (early) return withPlatformHeaders(early);
    }
    return withPlatformHeaders(await handle(request, runtimeContext));
  };
}

export { withPlatformHeaders, marksNoStore };
