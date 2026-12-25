import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * Initial-workforce performance acceptance (B6p; INITIAL-DEPLOYMENT-PLAN §5.1, IP-1 to IP-4),
 * deliberately NOT part of `test:integration`, `test:perf:smoke` or any CI job: the files use
 * their own suffix (`*.initial-perf-spec.ts`), which neither `*.int-spec.ts` nor `*.perf-spec.ts`
 * matches. Run locally only (`pnpm --filter @iok/api test:perf:initial`); reference runs follow
 * docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md. Each spec creates and drops its own scratch
 * database; synthetic data only.
 */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/initial-workforce/**/*.initial-perf-spec.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup-employee-ids.ts'],
    fileParallelism: false,
    // IP-4 runs 30 minutes by default (the initial-release session); the deferred 120-minute
    // full-scale benchmark needs the long timeout.
    testTimeout: 10_800_000,
    hookTimeout: 3_600_000,
  },
});
