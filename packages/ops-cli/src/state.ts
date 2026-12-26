/**
 * Operator state directory with explicit workspace containment.
 *
 * Private material (CA key, session signing key, bridge credential, user
 * private keys) lives under `<cwd>/.veilgate-state/` by default. A state
 * directory outside the workspace requires an explicit `--allow-external-state`
 * opt-in so keys never silently escape into `$HOME` or another project.
 */

import { createPublicKey } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  exportPkcs8PrivateKey,
  exportSpkiPublicKey,
  generateEd25519KeyPair,
  sha256Hex
} from '@veilgate/core';
import { OpsCliError, type StateOptions } from './types.js';

export const DEFAULT_STATE_DIRNAME = '.veilgate-state';
export const REVOKED_KEY = '_auth/revoked.json';

export interface StatePaths {
  root: string;
  caPrivateKey: string;
  caPublicKey: string;
  caFingerprint: string;
  sessionPrivateKey: string;
  sessionPublicKey: string;
  bridgeCredential: string;
  certsDir: string;
  revoked: string;
}

export function statePaths(root: string): StatePaths {
  return {
    root,
    caPrivateKey: join(root, 'ca-private.pem'),
    caPublicKey: join(root, 'ca-public.pem'),
    caFingerprint: join(root, 'ca-fingerprint.txt'),
    sessionPrivateKey: join(root, 'session-private.pem'),
    sessionPublicKey: join(root, 'session-public.pem'),
    bridgeCredential: join(root, 'bridge-credential.txt'),
    certsDir: join(root, 'certs'),
    revoked: join(root, 'revoked.json')
  };
}

function insideWorkspace(cwd: string, target: string): boolean {
  const rel = relative(resolve(cwd), resolve(target));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function resolveStateDir(cwd: string, options: StateOptions = {}): string {
  const root = options.stateDir
    ? resolve(cwd, options.stateDir)
    : join(resolve(cwd), DEFAULT_STATE_DIRNAME);
  if (!insideWorkspace(cwd, root) && !options.allowExternalState) {
    throw new OpsCliError(
      'external-state-requires-opt-in',
      `state directory ${root} escapes workspace ${cwd}; pass --allow-external-state to confirm`
    );
  }
  return root;
}

function assertSafeMode(mode: number, path: string): void {
  if (process.platform === 'win32') return;
  if ((mode & 0o077) !== 0) {
    throw new OpsCliError(
      'unsafe-state-permissions',
      `${path} is accessible to group/others; tighten permissions to 0700/0600`
    );
  }
}

export async function ensureStateRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const info = await stat(root);
  if (!info.isDirectory()) throw new OpsCliError('invalid-state-root', `${root} is not a directory`);
  assertSafeMode(info.mode, root);
}

export async function ensureStateSubdir(root: string, relativeDir: string): Promise<string> {
  const path = resolve(root, relativeDir);
  if (!insideWorkspace(root, path)) {
    throw new OpsCliError('state-path-escape', `refusing path outside state root: ${relativeDir}`);
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

export async function readSecretFile(path: string): Promise<string | undefined> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  assertSafeMode(info.mode, path);
  return await readFile(path, 'utf8');
}

export async function writeSecretFile(
  path: string,
  content: string,
  options: { overwrite?: boolean } = {}
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const existing = await stat(path).catch(() => undefined);
  if (existing && !options.overwrite) {
    throw new OpsCliError('refusing-overwrite', `refusing to overwrite existing file: ${path}`);
  }
  if (existing) assertSafeMode(existing.mode, path);
  await writeFile(path, content, { mode: 0o600, flag: options.overwrite ? 'w' : 'wx' });
  await chmod(path, 0o600);
}

export function toPem(label: string, bytes: Uint8Array): string {
  const body = Buffer.from(bytes)
    .toString('base64')
    .match(/.{1,64}/g)
    ?.join('\n') ?? '';
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

/**
 * Import an Ed25519 private key PEM and derive the matching SPKI public PEM.
 * Throws if the public half exists but disagrees with the private half.
 */
export async function derivePublicPem(privatePem: string): Promise<string> {
  const der = createPublicKey(privatePem).export({ type: 'spki', format: 'der' });
  return toPem('PUBLIC KEY', new Uint8Array(der));
}

export async function loadOrCreateKeyPair(
  privatePath: string,
  publicPath: string,
  label: string
): Promise<{ privatePem: string; publicPem: string; created: boolean }> {
  const privatePem = await readSecretFile(privatePath);
  const publicPem = await readSecretFile(publicPath);
  if (privatePem) {
    const derived = await derivePublicPem(privatePem);
    if (publicPem && publicPem.trim() !== derived.trim()) {
      throw new OpsCliError(
        'keypair-mismatch',
        `${publicPath} does not match ${privatePath}; refusing to use an inconsistent ${label} key pair`
      );
    }
    if (!publicPem) await writeSecretFile(publicPath, derived, { overwrite: true });
    return { privatePem, publicPem: derived, created: false };
  }
  if (publicPem) {
    throw new OpsCliError(
      'missing-private-key',
      `${publicPath} exists without ${privatePath}; refusing to mint a new ${label} key`
    );
  }
  const pair = await generateEd25519KeyPair();
  const generatedPrivate = toPem('PRIVATE KEY', await exportPkcs8PrivateKey(pair.privateKey));
  const generatedPublic = toPem('PUBLIC KEY', await exportSpkiPublicKey(pair.publicKey));
  await writeSecretFile(privatePath, generatedPrivate);
  await writeSecretFile(publicPath, generatedPublic);
  return { privatePem: generatedPrivate, publicPem: generatedPublic, created: true };
}

export async function caFingerprint(publicPem: string): Promise<string> {
  const match = /-----BEGIN PUBLIC KEY-----([\s\S]*?)-----END PUBLIC KEY-----/.exec(publicPem);
  if (!match) throw new OpsCliError('invalid-ca-public-key', 'CA public key is not SPKI PEM');
  const der = new Uint8Array(Buffer.from((match[1] ?? '').replace(/\s+/g, ''), 'base64'));
  return await sha256Hex(der);
}

export interface RevokedList {
  revoked: string[];
}

export async function readRevokedList(path: string): Promise<RevokedList> {
  const text = await readSecretFile(path);
  if (!text) return { revoked: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpsCliError('invalid-revoked-list', `${path} is not valid JSON`);
  }
  const raw = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as RevokedList).revoked)
      ? (parsed as RevokedList).revoked
      : null;
  if (!raw || raw.some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new OpsCliError('invalid-revoked-list', `${path} must contain a revoked string array`);
  }
  return { revoked: [...new Set(raw as string[])].sort() };
}

export async function writeRevokedList(path: string, list: RevokedList): Promise<void> {
  await writeSecretFile(path, `${JSON.stringify({ revoked: [...new Set(list.revoked)].sort() }, null, 2)}\n`, {
    overwrite: true
  });
}

export function randomCredential(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}
