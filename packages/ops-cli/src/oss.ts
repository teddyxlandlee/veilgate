/**
 * Aliyun OSS operator operations: protected site uploads and revocation publish.
 *
 * Uploads go through the upstream @veilgate/storage-aliyun-oss adapter, with
 * the same key-space guards the runtime uses (`site/` vs `_auth/`).
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import {
  assertResourceKey,
  assertResourcePrefix,
  makeAuthWriter,
  type ObjectStore
} from '@veilgate/core';
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';
import type { CliIO, OssEnvInput } from './types.js';
import { REVOKED_KEY, readRevokedList } from './state.js';
import { OpsCliError } from './types.js';

export const DEFAULT_SITE_KEY_PREFIX = 'site/';

export const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  wasm: 'application/wasm'
});

export function contentTypeFor(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const extension = dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[extension] ?? 'application/octet-stream';
}

export interface OssConfig {
  region: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  securityToken?: string;
  endpoint?: string;
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const body = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const name = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let value = body.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[name] = value;
  }
  return out;
}

export async function readOssEnvFile(io: CliIO, path: string): Promise<Record<string, string>> {
  const text = await readFile(resolve(io.cwd, path), 'utf8').catch(() => {
    throw new OpsCliError('oss-env-unreadable', `cannot read OSS env file: ${path}`);
  });
  return parseEnvFile(text);
}

export function resolveOssConfig(env: OssEnvInput): OssConfig {
  const required = ['OSS_REGION', 'OSS_BUCKET', 'OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET'] as const;
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new OpsCliError(
      'oss-config-missing',
      `missing OSS configuration: ${missing.join(', ')} (set them in env or pass --oss-env FILE)`
    );
  }
  return {
    region: env.OSS_REGION!.trim(),
    bucket: env.OSS_BUCKET!.trim(),
    accessKeyId: env.OSS_ACCESS_KEY_ID!.trim(),
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET!.trim(),
    ...(env.OSS_SECURITY_TOKEN?.trim() ? { securityToken: env.OSS_SECURITY_TOKEN.trim() } : {}),
    ...(env.OSS_ENDPOINT?.trim() ? { endpoint: env.OSS_ENDPOINT.trim() } : {})
  };
}

export function createOssStore(config: OssConfig): ObjectStore {
  return createAliyunOssObjectStore({
    region: config.region,
    bucket: config.bucket,
    credentials: {
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      ...(config.securityToken ? { securityToken: config.securityToken } : {})
    },
    ...(config.endpoint ? { endpoint: config.endpoint } : {})
  });
}

export async function collectLocalFiles(dir: string): Promise<Map<string, string>> {
  const root = resolve(dir);
  const files = new Map<string, string>();
  const ignored = new Set(['.git', 'node_modules']);

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join('/');
        if (!rel) continue;
        assertResourceKey(rel);
        files.set(rel, full);
      }
      // Symlinks are skipped so a directory tree cannot read outside itself.
    }
  }

  await walk(root);
  return files;
}

export interface UploadOptions {
  dir: string;
  prefix?: string;
  dryRun?: boolean;
  deleteStale?: boolean;
  cacheControl?: string;
}

export interface UploadSummary {
  uploaded: string[];
  deleted: string[];
  totalBytes: number;
}

export async function uploadDirectory(
  store: ObjectStore,
  options: UploadOptions,
  io: CliIO
): Promise<UploadSummary> {
  const prefix = options.prefix ?? DEFAULT_SITE_KEY_PREFIX;
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  assertResourcePrefix(normalized);
  const files = await collectLocalFiles(resolve(io.cwd, options.dir));
  const summary: UploadSummary = { uploaded: [], deleted: [], totalBytes: 0 };

  if (options.deleteStale) {
    const existing = await store.list(normalized);
    for (const item of existing) {
      const rel = item.key.slice(normalized.length);
      if (!rel || !files.has(rel)) {
        assertResourceKey(item.key);
        if (options.dryRun) io.out(`[dry-run] delete ${item.key}`);
        else await store.delete(item.key);
        summary.deleted.push(item.key);
      }
    }
  }

  for (const [rel, full] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const key = `${normalized}${rel}`;
    assertResourceKey(key);
    const body = await readFile(full);
    const contentType = contentTypeFor(rel);
    summary.totalBytes += body.byteLength;
    if (options.dryRun) {
      io.out(`[dry-run] put ${key} (${contentType}, ${body.byteLength} bytes)`);
    } else {
      await store.put(key, new Uint8Array(body), {
        contentType,
        cacheControl: options.cacheControl ?? 'no-store'
      });
      io.out(`put ${key} (${contentType}, ${body.byteLength} bytes)`);
    }
    summary.uploaded.push(key);
  }

  return summary;
}

export async function publishRevokedList(store: ObjectStore, revokedPath: string): Promise<number> {
  const list = await readRevokedList(revokedPath);
  const writer = makeAuthWriter(store);
  await writer.put(
    REVOKED_KEY,
    new TextEncoder().encode(JSON.stringify(list, null, 2) + '\n'),
    { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' }
  );
  return list.revoked.length;
}
