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
          // Direct route test values. The gate stays off here. Route tests pass their own env.
          DIRECT_CHAT_HOSTS: 'chat.test',
          DIRECT_CHAT_ORIGINS: 'https://chat.test',
          SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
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
