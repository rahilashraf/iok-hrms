import { readFileSync } from 'node:fs';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * CI sharding (docs/CI.md): when IOK_TEST_SHARD_LIST names a file written by
 * `scripts/ci/test-shards.mjs list integration <n>`, run exactly those files. An empty or malformed
 * list is an error, never "run nothing". Without it, every integration test file runs.
 */
function shardFiles(): string[] | undefined {
  const listPath = process.env.IOK_TEST_SHARD_LIST;
  if (!listPath) return undefined;
  const files = readFileSync(listPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const bad = files.filter((f) => !/^test\/[A-Za-z0-9._/-]+\.int-spec\.ts$/.test(f));
  if (files.length === 0 || bad.length > 0) {
    throw new Error(`IOK_TEST_SHARD_LIST ${listPath}: empty or invalid entries ${bad.join(', ')}`);
  }
  return files;
}

/** With IOK_TEST_REPORT_JSON set, also write a JSON report there (checked by the CI shard job). */
const reportPath = process.env.IOK_TEST_REPORT_JSON;

/** Integration tests: run against a real, migrated PostgreSQL test database. */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: shardFiles() ?? ['test/**/*.int-spec.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup-employee-ids.ts'],
    // Database-backed tests share one database; run files serially to keep them isolated.
    // Each CI shard has its own database and still runs its files serially.
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 30_000,
    ...(reportPath ? { reporters: ['default', 'json'], outputFile: { json: reportPath } } : {}),
  },
});
