/** Shared operator-CLI types and typed errors. */

export class OpsCliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OpsCliError';
    this.code = code;
  }
}

export interface CliIO {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  out(message: string): void;
  err(message: string): void;
}

export interface StateOptions {
  stateDir?: string;
  allowExternalState?: boolean;
}

/** Values accepted from process env or an `--oss-env` file. */
export interface OssEnvInput {
  OSS_REGION?: string;
  OSS_BUCKET?: string;
  OSS_ACCESS_KEY_ID?: string;
  OSS_ACCESS_KEY_SECRET?: string;
  OSS_SECURITY_TOKEN?: string;
  OSS_ENDPOINT?: string;
  PUBLIC_HOST?: string;
  AUTH_HOST?: string;
  SITE_KEY_PREFIX?: string;
  SITE_CACHE_POLICY?: string;
  SITE_ETAG?: string;
}
