import {
  createCloudflarePagesFunction,
  type PlatformServices
} from '@veilgate/platform-cloudflare';
import { runPlatformContract } from '../../../test-utils/platform-contract.js';
import type { PlatformFixture } from '../../../test-utils/platform-fixture.js';

runPlatformContract({
  name: 'Cloudflare Pages',
  cdnHeaderNames: ['CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control'],
  previewHost: 'site.pages.dev',
  previewAuthHost: 'auth.site.pages.dev',
  makeCall(fixture: PlatformFixture, env, options) {
    return (request, context) => {
      const handler = createCloudflarePagesFunction({
        createContext: (services: PlatformServices) => fixture.createContext(services),
        env,
        now: options.now,
        log: options.log,
        ...(options.cache !== undefined ? { cache: options.cache } : {})
      });
      return handler({
        request,
        env,
        ...(context?.waitUntil ? { waitUntil: context.waitUntil } : {})
      });
    };
  }
});
