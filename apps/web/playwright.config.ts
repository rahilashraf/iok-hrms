import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices, type ReporterDescription } from '@playwright/test';
import { API_ENV, API_PORT, WEB_ORIGIN, WEB_PORT } from './e2e/env';

/**
 * CI sharding (docs/CI.md): when IOK_TEST_SHARD_LIST names a file written by
 * `scripts/ci/test-shards.mjs list e2e <n>`, the e2e project matches exactly those files (exact
 * absolute paths, not patterns). An empty or malformed list is an error, never "run nothing".
 */
const configDir = dirname(fileURLToPath(import.meta.url));

function shardMatch(): RegExp | undefined {
  const listPath = process.env.IOK_TEST_SHARD_LIST;
  if (!listPath) return undefined;
  const files = readFileSync(listPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const bad = files.filter((f) => !/^e2e\/[A-Za-z0-9._/-]+\.e2e\.ts$/.test(f));
  if (files.length === 0 || bad.length > 0) {
    throw new Error(`IOK_TEST_SHARD_LIST ${listPath}: empty or invalid entries ${bad.join(', ')}`);
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:${files.map((f) => escape(join(configDir, f))).join('|')})$`);
}

/** With IOK_TEST_REPORT_JSON set, also write a JSON report there (checked by the CI shard job). */
const reportPath = process.env.IOK_TEST_REPORT_JSON;
const reporter: ReporterDescription[] = reportPath
  ? [['list'], ['json', { outputFile: reportPath }]]
  : [['list']];

/**
 * Full-stack browser tests: the real API (built) on a disposable database and the
 * production build of this app. Build both first: `pnpm build` at the repository root.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: WEB_ORIGIN,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'e2e',
      testMatch: shardMatch() ?? /.*\.e2e\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      // Operational rehearsals (performance smoke test). Not part of the regular e2e run.
      name: 'ops',
      testMatch: /.*\.ops\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'screenshots',
      testMatch: /screenshots\.capture\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'node e2e/prepare-db.ts',
      url: `http://127.0.0.1:${API_PORT}/api/v1/health/ready`,
      env: API_ENV,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `pnpm exec next start --port ${WEB_PORT} --hostname localhost`,
      url: `http://localhost:${WEB_PORT}/login`,
      env: {
        API_INTERNAL_URL: `http://127.0.0.1:${API_PORT}`,
        // No proxy in front of the test web server: forward no client address.
        WEB_TRUSTED_PROXY_HOPS: '0',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
