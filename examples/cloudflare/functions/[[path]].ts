/**
 * Cloudflare Pages Functions catch-all entry.
 *
 * Cloudflare bundles this file; importing the compiled gateway keeps the
 * pnpm build as the single compilation step and avoids resolving workspace
 * TypeScript sources inside the Pages bundler.
 */

import { createExampleGateway } from '../dist/gateway.js';

export const onRequest = createExampleGateway();
