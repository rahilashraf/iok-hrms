import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * Performance stages, deliberately NOT part of `test:integration` (Owner decision D-6, Batch
 * 3.8C). Each creates and drops its own scratch database; synthetic data only. Thresholds and
 * assertions live in the specs and are unchanged.
 * - `pnpm test:perf:smoke`: the scheduling performance smoke (`scheduling-performance.perf-spec.ts`,
 *   formerly part of check 10), run as its own verification stage in every full run and in CI.
 * - `pnpm test:perf:s31`: the S31 full-volume acceptance run (Batch 3.8; it seeds about 1 M
 *   duties and runs for many minutes). A mandatory Phase 3 acceptance gate.
 */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.perf-spec.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup-employee-ids.ts'],
    fileParallelism: false,
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
  },
});
