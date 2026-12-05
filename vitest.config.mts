import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    // Live smoke tests drive the real CLI and take longer.
    testTimeout: process.env.ESTATE_LIVE === '1' ? 180_000 : 10_000,
    hookTimeout: process.env.ESTATE_LIVE === '1' ? 60_000 : 10_000,
  },
});
