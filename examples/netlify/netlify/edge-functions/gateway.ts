/**
 * Netlify Edge Function entry point.
 *
 * Netlify bundles this file with its own esbuild pass. Importing the compiled
 * gateway from `dist/` keeps the source build (pnpm build) as the single
 * compilation step for the example.
 */

import { createExampleGateway } from '../../dist/gateway.js';

export default createExampleGateway();
