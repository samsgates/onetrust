import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      AUTH_TOKEN_SECRET: 'test-secret-test-secret-test-secret-0123',
      DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      INTERNAL_SERVICE_TOKEN: 'test-internal-token-0123456789abcdef0123',
      LOCAL_AUTH_ENABLED: 'true',
      STORAGE_LOCAL_DIR: '/tmp/platform-test-objects',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://platform:platform@127.0.0.1:5432/platform_test'
    }
  }
});
