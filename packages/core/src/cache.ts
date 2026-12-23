/**
 * Cache policy for protected responses.
 *
 * Invariant: nothing the gate sends may be stored by a shared cache. Documents
 * revalidate (`private, no-cache`); only a module that marks a resource
 * immutable gets long browser-only caching. `Vary: Cookie` is always set.
 * Platform CDN headers are added by the relevant adapters, never here.
 */

export const GUARDED_DOCUMENT_CACHE_CONTROL = 'private, no-cache';
export const GUARDED_IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';
export const UNIFIED_NOT_FOUND_CACHE_CONTROL = 'no-store';

export type ResourceCachePolicy = 'revalidate' | 'immutable';

export function cacheControlForPolicy(policy: ResourceCachePolicy | undefined): string {
  return policy === 'immutable'
    ? GUARDED_IMMUTABLE_CACHE_CONTROL
    : GUARDED_DOCUMENT_CACHE_CONTROL;
}

/** Parse If-None-Match into entity tags with weak prefixes removed. */
export function parseIfNoneMatch(header: string | null | undefined): Set<string> {
  const tags = new Set<string>();
  if (!header) return tags;
  for (const raw of header.split(',')) {
    const tag = raw.trim();
    if (tag) tags.add(tag.replace(/^W\//, ''));
  }
  return tags;
}

export function ifNoneMatchMatches(header: string | null | undefined, etag: string): boolean {
  const tags = parseIfNoneMatch(header);
  if (tags.size === 0) return false;
  if (tags.has('*')) return true;
  const quoted = etag.startsWith('"') ? etag : `"${etag}"`;
  const unquoted = quoted.slice(1, -1);
  return tags.has(quoted) || tags.has(unquoted);
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}
