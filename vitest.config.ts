import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

function fromRoot(path: string): string {
  return fileURLToPath(new URL(path, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@veilgate\/core$/, replacement: fromRoot('./packages/core/src/index.ts') },
      { find: /^@veilgate\/auth$/, replacement: fromRoot('./packages/auth/src/index.ts') },
      { find: /^@veilgate\/login-cert$/, replacement: fromRoot('./packages/login-cert/src/index.ts') },
      {
        find: /^@veilgate\/example-runtime$/,
        replacement: fromRoot('./packages/example-runtime/src/index.ts')
      },
      { find: /^@veilgate\/resources-flat$/, replacement: fromRoot('./packages/resources-flat/src/index.ts') },
      {
        find: /^@veilgate\/platform-netlify$/,
        replacement: fromRoot('./packages/platform-netlify/src/index.ts')
      },
      {
        find: /^@veilgate\/platform-cloudflare$/,
        replacement: fromRoot('./packages/platform-cloudflare/src/index.ts')
      },
      {
        find: /^@veilgate\/storage-aliyun-oss$/,
        replacement: fromRoot('./packages/storage-aliyun-oss/src/index.ts')
      },
      {
        find: /^@veilgate\/ops-cli$/,
        replacement: fromRoot('./packages/ops-cli/src/index.ts')
      }
    ]
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'examples/*/test/**/*.test.ts'],
    testTimeout: 20_000
  }
});
