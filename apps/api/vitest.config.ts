import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Unit tests: fast, no database or network. */
export default defineConfig({
  // SWC emits decorator metadata, which Nest dependency injection relies on.
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.spec.ts', 'scripts/**/*.spec.ts'],
    environment: 'node',
    clearMocks: true,
    restoreMocks: true,
  },
});
