import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * Phase 3 Batch 3.8: the S31 full-volume acceptance performance run. It is deliberately NOT part
 * of `test:integration` (it seeds ≈ 1 M duties and runs for many minutes); run it on purpose with
 * `pnpm test:perf:s31` against the guarded local test server. It creates and drops its own
 * scratch database. Synthetic data only.
 */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.perf-spec.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
  },
});
