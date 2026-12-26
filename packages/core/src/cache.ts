/**
 * Cache policy for protected responses.
 *
 * Invariant: nothing the gate sends may be stored by a shared cache. Documents
 * revalidate (`private, no-cache`); only a module that marks a resource
 * immutable gets long browser-only caching. `Vary: Cookie` is always set.
 * Platform CDN headers are added by the relevant adapters, never here.
 *
 * Design decisions for these options:
 * - Policy is declared per `Resolution` by the resource module. There is no
 *   deployment-wide cache switch: `immutable` and long browser lifetimes are
 *   claims about specific bytes, not about a whole deployment.
 * - `revalidate` and `immutable` remain the safe presets. A structured policy
 *   adds a bounded `max-age` (and optional `stale-while-revalidate`) while this
 *   module still writes the complete header. Callers never supply a raw header
 *   value; the builder only emits private directives and cannot produce a
 *   shared-cache directive.
 * - `cacheKey`/`RuntimeContext.cache` are deliberately not consumed by the
 *   gate yet. A shared post-auth object cache needs its own invalidation and
 *   tenant/session-key design; the seam is kept for that follow-up.
 * - ETags default to a hash of the representation actually served. `stored`
 *   is an explicit per-resolution opt-in for adapters whose ETag is a reliable
 *   validator; missing or unsafe values fall back to the content hash.
 */

export const GUARDED_DOCUMENT_CACHE_CONTROL = 'private, no-cache';
export const GUARDED_IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';
export const UNIFIED_NOT_FOUND_CACHE_CONTROL = 'no-store';

/** The maximum browser cache lifetime Veilgate will emit for a resource. */
export const MAX_RESOURCE_CACHE_AGE_SECONDS = 31_536_000;

export interface ResourceCacheControl {
  /** Positive integer seconds; the response is still `private`. */
  maxAgeSeconds: number;
  /** Omit revalidation for the whole `max-age` window. */
  immutable?: boolean;
  /** Optional stale-while-revalidate window; not valid with `immutable`. */
  staleWhileRevalidateSeconds?: number;
}

export type ResourceCachePolicy = 'revalidate' | 'immutable' | ResourceCacheControl;

export type ResourceEtagMode = 'content' | 'stored' | 'none';

function isPositiveBoundedInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_RESOURCE_CACHE_AGE_SECONDS
  );
}

function cacheControlForStructuredPolicy(policy: ResourceCacheControl): string {
  if (!isPositiveBoundedInteger(policy.maxAgeSeconds)) {
    throw new Error('resource cache policy maxAgeSeconds must be a positive bounded integer');
  }
  if (policy.immutable !== undefined && typeof policy.immutable !== 'boolean') {
    throw new Error('resource cache policy immutable must be a boolean');
  }
  if (
    policy.staleWhileRevalidateSeconds !== undefined &&
    !isPositiveBoundedInteger(policy.staleWhileRevalidateSeconds)
  ) {
    throw new Error(
      'resource cache policy staleWhileRevalidateSeconds must be a positive bounded integer'
    );
  }
  if (policy.immutable === true && policy.staleWhileRevalidateSeconds !== undefined) {
    throw new Error('resource cache policy cannot combine immutable with stale-while-revalidate');
  }
  let value = `private, max-age=${policy.maxAgeSeconds}`;
  if (policy.immutable === true) value += ', immutable';
  if (policy.staleWhileRevalidateSeconds !== undefined) {
    value += `, stale-while-revalidate=${policy.staleWhileRevalidateSeconds}`;
  }
  return value;
}

export function cacheControlForPolicy(policy: ResourceCachePolicy | undefined): string {
  if (policy === undefined || policy === 'revalidate') {
    return GUARDED_DOCUMENT_CACHE_CONTROL;
  }
  if (policy === 'immutable') return GUARDED_IMMUTABLE_CACHE_CONTROL;
  if (typeof policy === 'object' && policy !== null && !Array.isArray(policy)) {
    return cacheControlForStructuredPolicy(policy);
  }
  // An untyped value is a module bug. Fail closed with the strictest policy
  // rather than emitting a header the module did not intend.
  return GUARDED_DOCUMENT_CACHE_CONTROL;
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
  // RFC 9110 §13.1.2 uses weak comparison here, so a weak response validator
  // (or a weak token in If-None-Match) still matches its opaque tag.
  const comparable = etag.startsWith('W/') ? etag.slice(2) : etag;
  const quoted = comparable.startsWith('"') ? comparable : `"${comparable}"`;
  const unquoted = quoted.slice(1, -1);
  return tags.has(quoted) || tags.has(unquoted);
}

/**
 * Validate an adapter-supplied ETag before putting it on a protected response.
 * A validator that cannot be represented safely as a single header value is
 * discarded; the gate then falls back to hashing the bytes it actually serves.
 * Weak tags are preserved, but both strong and weak tags are quoted.
 */
export function normalizeStoredEtag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const weak = trimmed.startsWith('W/');
  let inner = weak ? trimmed.slice(2) : trimmed;
  if (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) {
    inner = inner.slice(1, -1);
  }
  // Reject quotes, CTLs, and commas: the gate's If-None-Match list parser is
  // comma-delimited, and a comma inside an opaque tag would make the validator
  // unusable after a round trip.
  if (!inner || /[ "\u0000-\u001f\u007f,]/.test(inner)) return null;
  return `${weak ? 'W/' : ''}"${inner}"`;
}

export function etagModeForResolution(value: unknown): ResourceEtagMode {
  if (value === undefined) return 'content';
  if (value === 'content' || value === 'stored' || value === 'none') return value;
  throw new Error('invalid resource etag mode');
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}
