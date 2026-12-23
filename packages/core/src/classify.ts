/**
 * Path classification. This is the single source of truth for "is this URL an
 * auth endpoint or a protected resource", and it runs before any resource
 * module or storage access.
 */

export type Classified =
  | { kind: 'auth'; path: string }
  | { kind: 'gate'; path: string }
  | { kind: 'reject' };

export class PathRejection extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PathRejection';
    this.code = code;
  }
}

export interface DecodedPath {
  /** Decoded, non-empty path segments. */
  segments: string[];
  /** True when the raw pathname ended in a slash (other than the root). */
  trailingSlash: boolean;
}

function reject(code: string, message: string): never {
  throw new PathRejection(code, message);
}

/**
 * Strict decode of one URL pathname. Rejects exactly the forms that make "is
 * the first segment `_auth`?" ambiguous:
 *   - NUL, backslash, malformed percent escapes
 *   - a decoded segment containing `/`
 *   - dot segments (`..`, `%2e%2e`, `.`, `%2e`)
 *   - control characters
 *
 * Empty segments are removed, per §4.2. That makes a double slash safe and
 * predictable while still preventing a decoded `/` from fabricating one.
 */
export function decodePath(pathname: string): DecodedPath {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
    reject('path-shape', 'pathname must start with /');
  }
  if (pathname.includes('\0') || pathname.includes('\\')) {
    reject('forbidden-character', 'pathname contains NUL or backslash');
  }
  if (/[\u0000-\u001f\u007f]/.test(pathname)) {
    reject('control-character', 'pathname contains a control character');
  }
  const trailingSlash = pathname.length > 1 && pathname.endsWith('/');
  const segments: string[] = [];
  for (const raw of pathname.split('/')) {
    if (raw === '') continue;
    if (raw === '.' || raw === '..') reject('dot-segment', 'pathname contains a dot segment');
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      reject('bad-escape', 'pathname contains an invalid percent escape');
    }
    if (decoded === '' || decoded === '.' || decoded === '..') {
      reject('dot-segment', 'pathname contains a decoded dot segment');
    }
    if (decoded.includes('/')) {
      reject('encoded-slash', 'path segment decodes to a slash');
    }
    if (decoded.includes('\\') || decoded.includes('\0') || /[\u0000-\u001f\u007f]/.test(decoded)) {
      reject('forbidden-character', 'decoded path segment contains a forbidden character');
    }
    segments.push(decoded);
  }
  return { segments, trailingSlash };
}

/**
 * Classify a URL pathname. Only the root first segment is reserved; a deep
 * `/read/_auth/x` remains a resource path (and the resource reader separately
 * refuses to construct a key under `_auth/`).
 */
export function classifyPath(pathname: string): Classified {
  let decoded: DecodedPath;
  try {
    decoded = decodePath(pathname);
  } catch {
    return { kind: 'reject' };
  }
  if (decoded.segments[0] === '_auth') {
    return { kind: 'auth', path: pathname };
  }
  return { kind: 'gate', path: pathname };
}

/**
 * Parse the subroute below `/_auth`. `/_auth` and `/_auth/` are both the panel
 * root; segments are compared after one strict decode, preserving case.
 */
export function authSubpath(pathname: string): { ok: true; segments: string[] } | { ok: false } {
  let decoded: DecodedPath;
  try {
    decoded = decodePath(pathname);
  } catch {
    return { ok: false };
  }
  if (decoded.segments[0] !== '_auth') return { ok: false };
  return { ok: true, segments: decoded.segments.slice(1) };
}
