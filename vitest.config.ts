import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const remoteBindings = process.env.VITEST_PROJECT === 'integration';

const require = createRequire(import.meta.url);
const pgProtocolCjs = createRequire(require.resolve('pg')).resolve('pg-protocol');

export default defineConfig({
  resolve: { alias: [{ find: /^pg-protocol$/, replacement: pgProtocolCjs }] },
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
          CHAT_TOOLS_HMAC_SECRET: 'test-chat-tools-hmac-secret',
        },
      },
    }),
  ],
  test: {
    // pg-protocol ships an ESM build at esm/index.js without "type": "module".
    // The workers pool loads it as CommonJS and fails, so Vite inlines it.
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
