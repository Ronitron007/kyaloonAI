import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const remoteBindings = process.env.VITEST_PROJECT === 'integration';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings,
      // Test-only values for the Worker secrets. Real values are set with
      // `wrangler versions secret put` per environment; see .dev.vars.example.
      miniflare: {
        bindings: {
          PROXY_SHARED_SECRET: 'test-proxy-shared-secret',
          RAG_ADMIN_TOKEN: 'test-rag-admin-token',
        },
      },
    }),
  ],
  test: {
    include:
      process.env.VITEST_PROJECT === 'integration'
        ? ['tests/**/integration/**/*.integration.test.ts']
        : ['tests/**/*.test.ts'],
    exclude:
      process.env.VITEST_PROJECT === 'integration'
        ? undefined
        : ['tests/**/integration/**'],
  },
});
