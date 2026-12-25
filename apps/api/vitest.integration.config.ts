import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Integration tests: run against a real, migrated PostgreSQL test database. */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.int-spec.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup-employee-ids.ts'],
    // Database-backed tests share one database; run files serially to keep them isolated.
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
