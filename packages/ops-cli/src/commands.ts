/** Argument parsing and command dispatch for `veilgate-ops`. */

import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEFAULT_ISSUER, issueUserCertificate, verifyCertificateText } from './crypto.js';
import { exportDeploymentEnv } from './env.js';
import {
  createOssStore,
  publishRevokedList,
  readOssEnvFile,
  resolveOssConfig,
  uploadDirectory
} from './oss.js';
import {
  caFingerprint,
  ensureStateRoot,
  ensureStateSubdir,
  loadOrCreateKeyPair,
  randomCredential,
  readRevokedList,
  readSecretFile,
  resolveStateDir,
  statePaths,
  writeRevokedList,
  writeSecretFile
} from './state.js';
import { OpsCliError, type CliIO, type OssEnvInput, type StateOptions } from './types.js';

export const HELP_TEXT = `veilgate-ops — Veilgate operator CLI

Usage:
  veilgate-ops init [--state-dir DIR] [--allow-external-state]
  veilgate-ops cert issue --sub NAME [--days N] [--jti HEX] [--out DIR] [--issuer ISS]
  veilgate-ops cert list
  veilgate-ops cert revoke <jti...>
  veilgate-ops cert publish-revoked [--oss-env FILE]
  veilgate-ops cert verify <certificate-file> [--issuer ISS]
  veilgate-ops env export [--public-host HOST --auth-host HOST] [--oss-env FILE] [--out DIR]
                         [--site-key-prefix PREFIX] [--site-cache-policy POLICY] [--site-etag MODE]
  veilgate-ops upload --dir DIR [--prefix PREFIX] [--dry-run] [--delete] [--oss-env FILE]

Common options:
  --state-dir DIR                 state root (default: <cwd>/.veilgate-state)
  --allow-external-state          confirm writing private keys outside <cwd>
  --oss-env FILE                  env file with OSS_* and optional PUBLIC_HOST/AUTH_HOST/SITE_*

OSS variables (env or --oss-env):
  OSS_REGION, OSS_BUCKET, OSS_ACCESS_KEY_ID, OSS_ACCESS_KEY_SECRET,
  OSS_SECURITY_TOKEN (optional), OSS_ENDPOINT (optional)
`;

const BOOLEAN_FLAGS = new Set(['help', 'dry-run', 'delete', 'allow-external-state']);

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(tokens: readonly string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  // `pnpm run <script> -- <args>` may forward a leading `--` separator.
  const args = tokens[0] === '--' ? tokens.slice(1) : tokens;
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string;
    if (endOfFlags) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfFlags = true;
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = (eq === -1 ? token : token.slice(0, eq)).slice(2);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new OpsCliError('invalid-option', `invalid option ${token}`);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) {
        const raw = token.slice(eq + 1);
        if (raw !== 'true' && raw !== 'false') {
          throw new OpsCliError('invalid-option', `--${name} expects true or false`);
        }
        flags[name] = raw === 'true';
      } else {
        flags[name] = true;
      }
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      }
    }
    if (value === undefined || value === '') {
      throw new OpsCliError('missing-option-value', `--${name} requires a value`);
    }
    flags[name] = value;
  }
  return { positionals, flags };
}

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}

function stateOptions(flags: Record<string, string | boolean>): StateOptions {
  return {
    stateDir: stringFlag(flags, 'state-dir'),
    allowExternalState: boolFlag(flags, 'allow-external-state')
  };
}

function requireFlag(flags: Record<string, string | boolean>, name: string): string {
  const value = stringFlag(flags, name);
  if (!value) throw new OpsCliError('missing-option', `--${name} is required`);
  return value;
}

function positiveInteger(value: string, name: string): number {
  if (!/^[0-9]+$/.test(value)) throw new OpsCliError('invalid-option', `--${name} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new OpsCliError('invalid-option', `--${name} must be a positive integer`);
  }
  return parsed;
}

function assertJti(value: string): void {
  if (!/^[0-9a-f]{16}$/.test(value)) {
    throw new OpsCliError('invalid-jti', `certificate jti must be 16 lowercase hex characters (got ${JSON.stringify(value)})`);
  }
}

function slugify(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || 'user';
}

async function ossEnv(io: CliIO, flags: Record<string, string | boolean>): Promise<OssEnvInput> {
  const file = stringFlag(flags, 'oss-env');
  const fromFile = file ? await readOssEnvFile(io, file) : {};
  return { ...io.env, ...fromFile };
}

async function requireCa(stateDir: string): Promise<{ caPrivatePem: string; caPublicPem: string }> {
  const paths = statePaths(stateDir);
  const [caPrivatePem, caPublicPem] = await Promise.all([
    readSecretFile(paths.caPrivateKey),
    readSecretFile(paths.caPublicKey)
  ]);
  if (!caPrivatePem || !caPublicPem) {
    throw new OpsCliError('state-not-initialised', 'run `veilgate-ops init` first');
  }
  return { caPrivatePem, caPublicPem };
}

async function handleInit(flags: Record<string, string | boolean>, io: CliIO): Promise<void> {
  const root = resolveStateDir(io.cwd, stateOptions(flags));
  await ensureStateRoot(root);
  const paths = statePaths(root);
  const ca = await loadOrCreateKeyPair(paths.caPrivateKey, paths.caPublicKey, 'CA');
  const session = await loadOrCreateKeyPair(
    paths.sessionPrivateKey,
    paths.sessionPublicKey,
    'session signing'
  );
  const existing = (await readSecretFile(paths.bridgeCredential))?.trim();
  let createdCredential = false;
  if (!existing) {
    await writeSecretFile(paths.bridgeCredential, `${randomCredential()}\n`);
    createdCredential = true;
  }
  const fp = await caFingerprint(ca.publicPem);
  await writeSecretFile(paths.caFingerprint, `${fp}\n`, { overwrite: true });

  io.out(`state: ${root}`);
  io.out(`CA keypair: ${ca.created ? 'created' : 'reused'} (fingerprint ${fp})`);
  io.out(`session signing keypair: ${session.created ? 'created' : 'reused'}`);
  io.out(`AUTH_BRIDGE_CREDENTIAL: ${createdCredential ? 'created' : 'reused'}`);
  io.out('CA private key stays local; export public/bridge values with `veilgate-ops env export`.');
}

async function handleCert(
  args: string[],
  flags: Record<string, string | boolean>,
  io: CliIO
): Promise<void> {
  const action = args[0];
  if (!action) throw new OpsCliError('missing-command', 'usage: veilgate-ops cert <issue|list|revoke|publish-revoked|verify>');
  const root = resolveStateDir(io.cwd, stateOptions(flags));
  const paths = statePaths(root);

  switch (action) {
    case 'issue': {
      const sub = requireFlag(flags, 'sub').trim();
      if (!sub || sub.length > 200) {
        throw new OpsCliError('invalid-sub', '--sub must be a non-empty string of at most 200 characters');
      }
      const days = stringFlag(flags, 'days') ? positiveInteger(stringFlag(flags, 'days')!, 'days') : 90;
      const jti = stringFlag(flags, 'jti');
      if (jti) assertJti(jti);
      const issuer = stringFlag(flags, 'issuer') ?? DEFAULT_ISSUER;
      const { caPrivatePem } = await requireCa(root);
      if (jti) {
        const existing = await readSecretFile(join(paths.certsDir, `${jti}.json`));
        if (existing) throw new OpsCliError('jti-exists', `certificate ${jti} already exists in state`);
      }
      const material = await issueUserCertificate(caPrivatePem, {
        sub,
        days,
        issuer,
        ...(jti ? { jti } : {})
      });
      const cert = material.certificate;
      const record = {
        jti: cert.jti,
        sub: cert.sub,
        pub: cert.pub,
        iat: cert.iat,
        exp: cert.exp,
        iss: cert.iss,
        raw: cert.raw
      };
      await ensureStateSubdir(root, 'certs');
      await writeSecretFile(join(paths.certsDir, `${cert.jti}.json`), `${JSON.stringify(record, null, 2)}\n`);

      const outDir = stringFlag(flags, 'out')
        ? resolve(io.cwd, stringFlag(flags, 'out')!)
        : await ensureStateSubdir(root, 'users');
      await ensureStateRoot(outDir);
      const base = `${slugify(sub)}-${cert.jti}`;
      const privatePath = join(outDir, `${base}.private.pem`);
      const certPath = join(outDir, `${base}.certificate.txt`);
      await writeSecretFile(privatePath, material.userPrivatePem);
      await writeSecretFile(certPath, `${cert.raw}\n`);

      io.out(`issued: ${cert.jti} (${cert.sub}, exp ${new Date(cert.exp * 1000).toISOString()})`);
      io.out(`user public key (send to CA/admin if generated by user): ${cert.pub}`);
      io.out(`user private key (import into browser panel, never upload): ${privatePath}`);
      io.out(`certificate (import into browser panel): ${certPath}`);
      break;
    }
    case 'list': {
      let files: string[];
      try {
        files = (await readdir(paths.certsDir)).filter((name) => name.endsWith('.json')).sort();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') files = [];
        else throw error;
      }
      const revoked = (await readRevokedList(paths.revoked)).revoked;
      const revokedSet = new Set(revoked);
      const now = Math.floor(io.now());
      if (files.length === 0) {
        io.out('(no certificates issued)');
        break;
      }
      io.out('JTI              SUB                EXP                      STATUS');
      for (const file of files) {
        const text = await readSecretFile(join(paths.certsDir, file));
        if (!text) continue;
        const record = JSON.parse(text) as { jti: string; sub: string; exp: number };
        const status = revokedSet.has(record.jti)
          ? 'REVOKED'
          : record.exp < now
            ? 'EXPIRED'
            : 'VALID';
        io.out(
          `${record.jti.padEnd(16)} ${record.sub.padEnd(18)} ${new Date(record.exp * 1000).toISOString().padEnd(24)} ${status}`
        );
      }
      break;
    }
    case 'revoke': {
      const jtis = args.slice(1);
      if (jtis.length === 0) throw new OpsCliError('missing-option', 'usage: veilgate-ops cert revoke <jti...>');
      for (const jti of jtis) assertJti(jti);
      const current = await readRevokedList(paths.revoked);
      const next = { revoked: [...current.revoked, ...jtis] };
      await writeRevokedList(paths.revoked, next);
      io.out(`revoked ${jtis.length} jti; total ${next.revoked.length}`);
      io.out('run `veilgate-ops cert publish-revoked` to apply the list to OSS.');
      break;
    }
    case 'publish-revoked': {
      const store = createOssStore(resolveOssConfig(await ossEnv(io, flags)));
      const count = await publishRevokedList(store, paths.revoked);
      io.out(`published _auth/revoked.json (${count} revoked jti)`);
      break;
    }
    case 'verify': {
      const file = args[1];
      if (!file) throw new OpsCliError('missing-option', 'usage: veilgate-ops cert verify <certificate-file>');
      const { caPublicPem } = await requireCa(root);
      const text = await readFile(resolve(io.cwd, file), 'utf8');
      const issuer = stringFlag(flags, 'issuer');
      const cert = await verifyCertificateText(text, caPublicPem, {
        issuer: issuer === undefined ? null : issuer
      });
      io.out(`verified: sub=${cert.sub} jti=${cert.jti} iss=${cert.iss} exp=${new Date(cert.exp * 1000).toISOString()}`);
      break;
    }
    default:
      throw new OpsCliError('unknown-command', `unknown cert command: ${action}`);
  }
}

async function handleEnv(
  args: string[],
  flags: Record<string, string | boolean>,
  io: CliIO
): Promise<void> {
  const action = args[0];
  if (action !== 'export') {
    throw new OpsCliError('unknown-command', 'usage: veilgate-ops env export [--public-host HOST --auth-host HOST] [--oss-env FILE]');
  }
  const root = resolveStateDir(io.cwd, stateOptions(flags));
  const source = await ossEnv(io, flags);
  const publicHost = stringFlag(flags, 'public-host') ?? source.PUBLIC_HOST?.trim();
  const authHost = stringFlag(flags, 'auth-host') ?? source.AUTH_HOST?.trim();
  if (!publicHost) {
    throw new OpsCliError('missing-option', '--public-host or PUBLIC_HOST is required');
  }
  if (!authHost) {
    throw new OpsCliError('missing-option', '--auth-host or AUTH_HOST is required');
  }
  const files = await exportDeploymentEnv(
    root,
    {
      publicHost,
      authHost,
      oss: source,
      outDir: stringFlag(flags, 'out'),
      siteKeyPrefix: stringFlag(flags, 'site-key-prefix') ?? source.SITE_KEY_PREFIX?.trim(),
      siteCachePolicy: stringFlag(flags, 'site-cache-policy') ?? source.SITE_CACHE_POLICY?.trim(),
      siteEtag: stringFlag(flags, 'site-etag') ?? source.SITE_ETAG?.trim()
    },
    io
  );
  io.out(`auth origin env:  ${files.authEnvPath} (contains SESSION_SIGNING_KEY — auth project only)`);
  io.out(`main origin env:  ${files.mainEnvPath} (contains SESSION_VERIFY_KEYS — main project only)`);
  io.out('Fill in any commented OSS_* values; do not commit these env files or import auth.env into the main project.');
}

async function handleUpload(
  flags: Record<string, string | boolean>,
  io: CliIO
): Promise<void> {
  const dir = requireFlag(flags, 'dir');
  const store = createOssStore(resolveOssConfig(await ossEnv(io, flags)));
  const summary = await uploadDirectory(
    store,
    {
      dir,
      prefix: stringFlag(flags, 'prefix'),
      dryRun: boolFlag(flags, 'dry-run'),
      deleteStale: boolFlag(flags, 'delete'),
      cacheControl: stringFlag(flags, 'cache-control')
    },
    io
  );
  io.out(
    `${boolFlag(flags, 'dry-run') ? 'planned' : 'uploaded'} ${summary.uploaded.length} objects ` +
      `(${summary.totalBytes} bytes), deleted ${summary.deleted.length}`
  );
}

function defaultIO(): CliIO {
  return {
    cwd: process.cwd(),
    env: process.env,
    now: () => Math.floor(Date.now() / 1000),
    out: (message) => console.log(message),
    err: (message) => console.error(message)
  };
}

/** Run a CLI invocation; returns an exit code (0 on success, 1 on failure). */
export async function run(argv: readonly string[], io: CliIO = defaultIO()): Promise<number> {
  try {
    const { positionals, flags } = parseArgs(argv);
    if (boolFlag(flags, 'help') || positionals.length === 0 || positionals[0] === 'help') {
      io.out(HELP_TEXT);
      return 0;
    }
    const command = positionals[0];
    switch (command) {
      case 'init':
        await handleInit(flags, io);
        return 0;
      case 'cert':
        await handleCert(positionals.slice(1), flags, io);
        return 0;
      case 'env':
        await handleEnv(positionals.slice(1), flags, io);
        return 0;
      case 'upload':
        await handleUpload(flags, io);
        return 0;
      default:
        throw new OpsCliError('unknown-command', `unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof OpsCliError) {
      io.err(`veilgate-ops [${error.code}]: ${error.message}`);
    } else {
      const name = error instanceof Error && /^[A-Za-z0-9-]{1,64}$/.test(error.name) ? error.name : 'error';
      io.err(`veilgate-ops [${name}]: operation failed`);
    }
    return 1;
  }
}
