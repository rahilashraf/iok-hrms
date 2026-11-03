import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertSafeTestDatabase } from '../../scripts/test-database-guard.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { TEST_ENV } from '../helpers.js';

const run = promisify(execFile);

export interface ScratchDatabase {
  readonly url: string;
  readonly env: NodeJS.ProcessEnv;
  drop(): Promise<void>;
}

/**
 * A new, empty, migrated database next to the guarded test database (same server, a
 * `…_test` name), for tests that need a pristine installation, e.g. "no Owner exists yet".
 * Both the base and the scratch target pass the test-database guard before anything runs,
 * and migrations are applied with `prisma migrate deploy` exactly as in deployment.
 */
export async function createScratchDatabase(label: string): Promise<ScratchDatabase> {
  assertSafeTestDatabase(process.env);
  const base = new URL(process.env.DATABASE_URL ?? '');
  const name = `iok_${label}_${randomBytes(4).toString('hex')}_test`;
  const target = new URL(base);
  target.pathname = `/${name}`;
  const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
  assertSafeTestDatabase(env);

  const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: base.toString() }) });
  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }
  await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

  return {
    url: target.toString(),
    env,
    async drop() {
      const client = new PrismaClient({
        adapter: new PrismaPg({ connectionString: base.toString() }),
      });
      try {
        await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await client.$disconnect();
      }
    },
  };
}
