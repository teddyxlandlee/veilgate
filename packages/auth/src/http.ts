/** HTTP plumbing shared by the auth routes and the main-origin bridge. */

const DEFAULT_BODY_LIMIT = 64 * 1024;

export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

export class InvalidJsonError extends Error {
  constructor() {
    super('request body is not valid JSON');
    this.name = 'InvalidJsonError';
  }
}

/** Read a request body with a hard byte limit, before JSON parsing. */
export async function readBodyText(
  request: Request,
  limit: number = DEFAULT_BODY_LIMIT
): Promise<string> {
  const lengthHeader = request.headers.get('content-length');
  if (lengthHeader !== null) {
    if (!/^[0-9]+$/.test(lengthHeader.trim())) throw new InvalidJsonError();
    if (Number(lengthHeader) > limit) throw new BodyTooLargeError(limit);
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new BodyTooLargeError(limit);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidJsonError();
  }
}

export async function readJsonBody(
  request: Request,
  limit: number = DEFAULT_BODY_LIMIT
): Promise<unknown> {
  const text = await readBodyText(request, limit);
  if (text.trim().length === 0) throw new InvalidJsonError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonError();
  }
}

export const AUTH_API_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer'
});

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...AUTH_API_HEADERS, ...extraHeaders }
  });
}

export function noContent(extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extraHeaders
    }
  });
}

export function methodNotAllowed(allow: string): Response {
  return jsonResponse(
    { error: 'method-not-allowed', message: `allowed methods: ${allow}` },
    405,
    { allow }
  );
}

export function authNotFoundResponse(): Response {
  return jsonResponse(
    { error: 'auth-not-found', message: '认证端点不存在' },
    404
  );
}

export function authErrorResponse(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): Response {
  return jsonResponse({ error: code, message, ...extra }, status);
}

/** Constant-time string comparison for the server-to-server bridge credential. */
export function constantTimeStringEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  // Length is observable; the credential is a deployment secret, not a
  // password oracle, but compare all bytes when lengths match.
  if (a.length !== b.length) {
    // Still touch both buffers so length mismatch does not return instantly
    // with an extremely small timing difference for equal-prefix secrets.
    let diff = 1;
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) {
      diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    }
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export function bearerCredential(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer[ ]+(.+)$/i.exec(header.trim());
  if (!match) return null;
  return match[1]?.trim() ?? null;
}
