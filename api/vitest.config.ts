import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Runs before each test file: points the app at the test database.
    setupFiles: ['./test/setup.ts'],
    // Runs once before all tests: applies migrations to the test database.
    globalSetup: ['./test/global-setup.ts'],
    // Test files share one database, so run them one at a time.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
