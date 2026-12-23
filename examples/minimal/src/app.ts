/**
 * Assemble a complete same-origin Veilgate stack in one place.
 *
 * The pieces are deliberately visible so this file can be copied and adapted:
 * a login method, the auth runtime, a resource store, a FlatFilesModule, and
 * the RuntimeContext that the core handle() consumes.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MemoryObjectStore,
  ResourceRouter,
  generateEd25519KeyPair,
  handle,
  makeResourceReader,
  resolveDeploymentConfig,
  type DeploymentConfig,
  type RuntimeContext
} from '@veilgate/core';
import { createAuthRuntime, type PanelAssets } from '@veilgate/auth';
import { FlatFilesModule } from '@veilgate/resources-flat';
import {
  DEFAULT_DEMO_PASSWORD,
  createDemoPasswordLogin
} from './login.js';

export const EXAMPLE_HOST = '127.0.0.1';

type SiteEntries = Record<string, { body: Uint8Array; contentType: string }>;

async function readPanelAssets(): Promise<PanelAssets> {
  const [indexHtml, appJs, styleCss] = await Promise.all([
    readFile(fileURLToPath(new URL('../panel/index.html', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../panel/app.js', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../panel/style.css', import.meta.url)), 'utf8')
  ]);
  return { indexHtml, appJs, styleCss };
}

async function walkSite(directory: string, prefix = ''): Promise<SiteEntries> {
  const entries: SiteEntries = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const keyPart = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(entries, await walkSite(fullPath, keyPart));
    } else if (entry.isFile()) {
      entries[`site/${keyPart}`] = {
        body: new Uint8Array(await readFile(fullPath)),
        // Known extensions are mapped by FlatFilesModule; this is the fallback.
        contentType: 'application/octet-stream'
      };
    }
  }
  return entries;
}

async function readSiteEntries(): Promise<SiteEntries> {
  return await walkSite(fileURLToPath(new URL('../site/', import.meta.url)));
}

export interface ExampleApp {
  readonly config: DeploymentConfig;
  readonly handleRequest: (request: Request) => Promise<Response>;
}

export interface CreateExampleAppOptions {
  /** Defaults to the public demo password printed by the server entrypoint. */
  password?: string;
  log?: RuntimeContext['log'];
  now?: () => number;
}

/**
 * Build the example. Sessions live only in memory and signing keys are
 * generated for this process, so restarting the process signs everyone out.
 */
export async function createExampleApp(
  options: CreateExampleAppOptions = {}
): Promise<ExampleApp> {
  const login = createDemoPasswordLogin(options.password ?? DEFAULT_DEMO_PASSWORD);
  const config = resolveDeploymentConfig(
    {
      PUBLIC_HOST: EXAMPLE_HOST,
      AUTH_MODE: 'same-origin'
    },
    {
      credentialCustody: login.credentialCustody,
      // Local HTTP is intentional. Production deployments keep requireHttps on.
      requireHttps: false
    }
  );

  const keys = await generateEd25519KeyPair();
  const panelAssets = await readPanelAssets();
  const authStore = new MemoryObjectStore();
  const siteStore = new MemoryObjectStore({
    initial: await readSiteEntries()
  });

  const auth = createAuthRuntime({
    config,
    login,
    signingKey: keys.privateKey,
    authReader: authStore,
    authWriter: authStore,
    panelAssets
  });

  const ctx: RuntimeContext = {
    config,
    env: {
      PUBLIC_HOST: EXAMPLE_HOST,
      AUTH_MODE: 'same-origin'
    },
    secret: () => undefined,
    fetch: globalThis.fetch.bind(globalThis),
    now: options.now ?? (() => Math.floor(Date.now() / 1000)),
    cache: null,
    log: options.log ?? (() => {}),
    sessionVerifyKeys: [keys.publicKey],
    resourceReader: makeResourceReader(siteStore),
    resourceRouter: new ResourceRouter([
      new FlatFilesModule({
        mount: '/',
        keyPrefix: 'site/',
        indexFile: 'index.html'
      })
    ]),
    auth
  };

  return {
    config,
    handleRequest: (request: Request) => handle(request, ctx)
  };
}
