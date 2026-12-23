/**
 * `next` (post-login return target) validation.
 *
 * Never use `startsWith('/')` as the check: it accepts `//evil.example`. Always
 * construct a URL against the configured main origin and compare origins, plus
 * reject backslashes and control characters.
 */

import { classifyPath } from './classify.js';
import {
  authOriginHost,
  mainOrigin,
  mainOriginHost,
  type DeploymentConfig
} from './config.js';

const MAX_NEXT_LENGTH = 2048;

function hasControlOrBackslash(value: string): boolean {
  return /[\u0000-\u001f\u007f\\]/.test(value);
}

export function defaultNext(config: DeploymentConfig): string {
  return config.topology.mode === 'same-origin' ? '/' : `${mainOrigin(config)}/`;
}

/**
 * Validate `next`. In same-origin mode the result is a relative path on the
 * main origin; in auth-origin mode it is an absolute URL whose origin is the
 * configured main origin. Anything invalid falls back to the main root.
 */
export function sanitizeNextUrl(
  next: unknown,
  config: DeploymentConfig,
  fallback: string = defaultNext(config)
): string {
  if (typeof next !== 'string') return fallback;
  const raw = next.trim();
  if (raw.length === 0 || raw.length > MAX_NEXT_LENGTH) return fallback;
  if (hasControlOrBackslash(raw)) return fallback;

  const base = `${mainOrigin(config)}/`;
  let parsed: URL;
  try {
    parsed = new URL(raw, base);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== 'https:') return fallback;
  if (parsed.username || parsed.password) return fallback;
  // Compare origins, not just hostnames: a different port is a different
  // origin, and a protocol downgrade/upgrade must not sneak through.
  if (parsed.origin !== mainOrigin(config)) return fallback;
  if (parsed.hostname !== mainOriginHost(config)) return fallback;
  // Auth origin is not a valid destination; it is the default auth panel.
  if (config.topology.mode === 'auth-origin' && parsed.hostname === authOriginHost(config)) {
    return fallback;
  }
  if (classifyPath(parsed.pathname).kind !== 'gate') return fallback;

  if (config.topology.mode === 'same-origin') {
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return parsed.toString();
}

export function isAllowedNextUrl(next: unknown, config: DeploymentConfig): boolean {
  if (typeof next !== 'string') return false;
  return sanitizeNextUrl(next, config, '__veilgate_invalid__') !== '__veilgate_invalid__';
}
