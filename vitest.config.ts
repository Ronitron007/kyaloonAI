import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const remoteBindings = process.env.VITEST_PROJECT === 'integration';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings,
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
