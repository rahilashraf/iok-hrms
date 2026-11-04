import { defineConfig, devices } from '@playwright/test';
import { API_ENV, API_PORT, WEB_ORIGIN, WEB_PORT } from './e2e/env';

/**
 * Full-stack browser tests: the real API (built) on a disposable database and the
 * production build of this app. Build both first: `pnpm build` at the repository root.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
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
      testMatch: /.*\.e2e\.ts/,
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
