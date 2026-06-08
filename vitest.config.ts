import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/tests/**', 'src/server.ts'],
    },
    // Each test file gets its own isolated module context
    isolate: true,
    // Increase timeout for gateway mock WS tests
    testTimeout: 15000,
  },
});
