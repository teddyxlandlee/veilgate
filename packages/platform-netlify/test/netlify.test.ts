import {
  createNetlifyGateway,
  type PlatformServices
} from '@veilgate/platform-netlify';
import { runPlatformContract } from '../../../test-utils/platform-contract.js';
import type { PlatformFixture } from '../../../test-utils/platform-fixture.js';

runPlatformContract({
  name: 'Netlify Edge',
  cdnHeaderNames: ['netlify-cdn-cache-control'],
  previewHost: 'site.netlify.app',
  previewAuthHost: 'auth.site.netlify.app',
  makeCall(fixture: PlatformFixture, env, options) {
    return (request, context) => {
      const handler = createNetlifyGateway({
        createContext: (services: PlatformServices) => fixture.createContext(services),
        env,
        now: options.now,
        log: options.log,
        ...(options.cache !== undefined ? { cache: options.cache } : {})
      });
      return handler(request, context);
    };
  }
});
