import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';

/** Verifies the committed migrations were applied by `prisma migrate deploy`. */
describe('database migrations', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('records the baseline migration as applied', async () => {
    const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`;

    expect(rows.map((r) => r.migration_name)).toContain('20261103000000_enable_citext');
  });

  it('enables the citext extension', async () => {
    const rows = await prisma.$queryRaw<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname = 'citext'`;

    expect(rows).toHaveLength(1);
  });

  it('compares citext values case-insensitively', async () => {
    const rows = await prisma.$queryRaw<{ same: boolean }[]>`
      SELECT 'Owner@Example.org'::citext = 'owner@example.org'::citext AS same`;

    expect(rows[0]?.same).toBe(true);
  });
});
