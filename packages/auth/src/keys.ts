/**
 * Parsing for the auth-only signing secret.
 *
 * SESSION_SIGNING_KEY:
 *   PEM, base64(PEM), or JSON `{ "key": "<PEM>", "kid": "optional" }`
 *
 * This lives in the auth package so the session signing secret is read nowhere
 * else. The gate and the main-origin bridge only receive public keys.
 */

export interface SigningKeyConfig {
  key: string;
  kid?: string;
}

export function parseSigningKey(value: string | undefined): SigningKeyConfig | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('SESSION_SIGNING_KEY JSON is malformed');
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('SESSION_SIGNING_KEY JSON must be an object');
    }
    const key = (parsed as { key?: unknown }).key;
    const kid = (parsed as { kid?: unknown }).kid;
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw new Error('SESSION_SIGNING_KEY JSON has no string "key"');
    }
    if (kid !== undefined && (typeof kid !== 'string' || kid.length === 0 || kid.length > 128)) {
      throw new Error('SESSION_SIGNING_KEY JSON "kid" must be a non-empty bounded string');
    }
    return kid === undefined ? { key: key.trim() } : { key: key.trim(), kid };
  }
  return { key: trimmed };
}

export function signingKeyFromEnv(
  env: Readonly<Record<string, string | undefined>>
): SigningKeyConfig | undefined {
  const value = env.SESSION_SIGNING_KEY;
  return parseSigningKey(value === '' ? undefined : value);
}

export function bridgeCredentialFromEnv(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  const value = env.AUTH_BRIDGE_CREDENTIAL?.trim();
  return value ? value : undefined;
}
