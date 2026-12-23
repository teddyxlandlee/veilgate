/** Login-adapter and auth-runtime contracts. */

import type {
  CredentialCustody,
  DeploymentConfig,
  ObjectReader,
  ObjectWriter,
  SessionVerifyKeyInput
} from '@veilgate/core';
import type { RuntimeContext } from '@veilgate/core';

export interface LoginPrincipal {
  sub: string;
  jti: string;
  method: string;
}

export interface LoginInput {
  /** Parsed JSON request body. The adapter validates its own shape. */
  body: unknown;
  request: Request;
}

export interface LoginContext {
  now: number;
  /** The auth origin host that the client proof must bind to. */
  audience: string;
  /** Auth-scoped reader; only keys under `_auth/` are accessible. */
  reader: ObjectReader;
  log(
    event: string,
    fields?: Record<string, string | number | boolean | undefined>
  ): void;
}

export interface LoginMethod {
  /** Declares where reusable credentials live, for topology validation. */
  readonly credentialCustody: CredentialCustody;
  verifyLogin(input: LoginInput, ctx: LoginContext): Promise<LoginPrincipal>;
}

/** A login failure whose status and message are safe to return to the client. */
export class LoginError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'LoginError';
    this.status = status;
    this.code = code;
  }
}

export interface LoginCodeRecord {
  sub: string;
  jti: string;
  method: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  next: string;
}

export interface IssuedLoginCode {
  code: string;
  expiresAt: number;
}

/**
 * Server-side one-time login-code state. The object-backed implementation is
 * deliberately a separate port: an adapter can use conditional writes or a
 * KV/R2 primitive with an atomic consume where the platform supports it.
 */
export interface LoginCodeStore {
  issue(record: LoginCodeRecord): Promise<IssuedLoginCode>;
  /** Atomically consume a code; returns null for unknown, expired or replayed codes. */
  consume(code: string, now: number): Promise<LoginCodeRecord | null>;
}

export interface PanelAssets {
  indexHtml: string;
  appJs: string;
  styleCss: string;
}

export interface AuthRuntimeOptions {
  config: DeploymentConfig;
  login: LoginMethod;
  signingKey: string | Uint8Array | CryptoKey;
  signingKid?: string;
  /** Wrapped internally with the auth key-space guard. */
  authReader: ObjectReader;
  /**
   * Wrapped internally with the auth key-space guard. Required when a code
   * store is not injected and the main-callback handoff needs to persist a
   * one-time code.
   */
  authWriter?: ObjectWriter;
  codeStore?: LoginCodeStore;
  panelAssets?: PanelAssets;
  /** Server-to-server credential for `/_auth/exchange` (main-callback). */
  bridgeCredential?: string;
  loginCodeTtlSeconds?: number;
  now?: () => number;
}

export interface AuthRuntime {
  readonly config: DeploymentConfig;
  handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response>;
}

export interface AuthBridgeOptions {
  config: DeploymentConfig;
  /** Verification public keys only. The bridge never holds a signing key. */
  sessionVerifyKeys: readonly SessionVerifyKeyInput[];
  bridgeCredential?: string;
  /** Defaults to the configured auth origin's `/_auth/exchange`. */
  exchangeUrl?: string;
  fetchTimeoutMs?: number;
  now?: () => number;
  panelAssets?: PanelAssets;
  log?: RuntimeContext['log'];
}

export interface AuthBridgeRuntime {
  readonly config: DeploymentConfig;
  handle(request: Request, url: URL, ctx: RuntimeContext): Promise<Response>;
}
