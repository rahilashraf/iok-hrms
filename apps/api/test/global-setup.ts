import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';

/**
 * Second line of defence for running Vitest directly (e.g. `vitest run -c
 * vitest.integration.config.ts`). The primary check runs in the `test:integration` script
 * before Prisma migrations execute.
 */
export default function setup(): void {
  assertSafeTestDatabase(process.env);
}
