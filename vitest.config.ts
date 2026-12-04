import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const remoteBindings = process.env.VITEST_PROJECT === 'integration';

// Test-only aliases for pg in the workers pool, which resolves require() with
// Node conditions. pg-protocol ships an ESM build without "type": "module",
// and pg-cloudflare's Node build is empty. wrangler's bundler picks the
// workerd builds itself, so deploys need no alias.
const require = createRequire(import.meta.url);
const requireFromPg = createRequire(require.resolve('pg'));
const pgProtocolCjs = requireFromPg.resolve('pg-protocol');
const pgCloudflareWorkerd = requireFromPg.resolve('pg-cloudflare').replace(/empty\.js$/, 'index.js');

export default defineConfig({
  resolve: {
    alias: [
      { find: /^pg-protocol$/, replacement: pgProtocolCjs },
      { find: /^pg-cloudflare$/, replacement: pgCloudflareWorkerd },
    ],
  },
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
          // Direct route test values. The gate stays off here. Route tests pass their own env.
          DIRECT_CHAT_HOSTS: 'chat.test',
          DIRECT_CHAT_ORIGINS: 'https://chat.test',
          SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
          // Node 06 section 9.1: the buying gate stays off. Agent tests turn it on for one ChatDO.
          BUYING_AGENT_ENABLED: 'false',
          // The catalog database tests run against a throwaway cluster only when these are set
          // (scripts/catalog-test-db.sh). They skip otherwise.
          CATALOG_TEST_DATABASE_URL: process.env.CATALOG_TEST_DATABASE_URL ?? '',
          FIND_PRODUCTS_TEST_DATABASE_URL: process.env.FIND_PRODUCTS_TEST_DATABASE_URL ?? '',
          FIND_PRODUCTS_SCALE_DATABASE_URL: process.env.FIND_PRODUCTS_SCALE_DATABASE_URL ?? '',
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
    // Local stubs for the AI and AI Search bindings. The integration project keeps the real remote bindings.
    setupFiles: remoteBindings ? [] : ['./tests/ai-stub.ts'],
  },
});
