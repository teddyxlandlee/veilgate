/** Origin role and transport checks that run before path classification. */

import {
  stripPort,
  type DeploymentConfig
} from './config.js';

export type OriginRole = 'main' | 'auth';

export interface TransportCheck {
  ok: boolean;
  /** Machine-readable reason; logs only, never part of a response body. */
  reason:
    | 'ok'
    | 'no-host'
    | 'insecure'
    | 'blocked-host'
    | 'wrong-host'
    | 'configuration';
  host: string;
}

function blocked(host: string, suffixes: readonly string[]): boolean {
  for (const raw of suffixes) {
    const suffix = raw.toLowerCase();
    if (suffix.startsWith('.')) {
      if (host.endsWith(suffix)) return true;
    } else if (host === suffix || host.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Transport policy from §4.5. It applies to every path, including `/_auth/*`.
 * Hosts come exclusively from the static topology, never from request headers.
 */
export function checkTransport(url: URL, config: DeploymentConfig): TransportCheck {
  const host = stripPort(url.host);
  if (!host) return { ok: false, reason: 'no-host', host: '' };
  if (!config.requireHttps && url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'insecure', host };
  }
  if (config.requireHttps && url.protocol !== 'https:') {
    return { ok: false, reason: 'insecure', host };
  }
  if (!config.topology.mainHost || !config.topology.authHost) {
    return { ok: false, reason: 'configuration', host };
  }
  if (blocked(host, config.blockedHostSuffixes)) {
    return { ok: false, reason: 'blocked-host', host };
  }
  const allowed =
    config.topology.mode === 'same-origin'
      ? [config.topology.mainHost]
      : [config.topology.mainHost, config.topology.authHost];
  if (!allowed.includes(host)) return { ok: false, reason: 'wrong-host', host };
  return { ok: true, reason: 'ok', host };
}

export function roleOfHost(host: string, config: DeploymentConfig): OriginRole | null {
  const bare = stripPort(host);
  if (bare === config.topology.mainHost) return 'main';
  if (config.topology.mode === 'auth-origin' && bare === config.topology.authHost) {
    return 'auth';
  }
  return null;
}
