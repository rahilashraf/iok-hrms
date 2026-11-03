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

    expect(rows.map((r) => r.migration_name)).toEqual(
      expect.arrayContaining(['20261103000000_enable_citext', '20261103120000_audit_events']),
    );
  });

  it('creates the audit table with its indexes, constraints and append-only triggers', async () => {
    const indexes = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE tablename = 'audit_events' ORDER BY indexname`;
    expect(indexes.map((i) => i.indexname)).toEqual([
      'audit_events_action_idx',
      'audit_events_actor_user_idx',
      'audit_events_correlation_idx',
      'audit_events_occurred_at_idx',
      'audit_events_pkey',
      'audit_events_subject_idx',
    ]);

    const checks = await prisma.$queryRaw<{ conname: string }[]>`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'audit_events'::regclass AND contype = 'c' ORDER BY conname`;
    expect(checks.map((c) => c.conname)).toEqual([
      'audit_events_action_format_check',
      'audit_events_actor_check',
      'audit_events_details_check',
      'audit_events_subject_check',
    ]);

    const triggers = await prisma.$queryRaw<{ tgname: string; tgenabled: string }[]>`
      SELECT tgname, tgenabled::text AS tgenabled FROM pg_trigger
      WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal ORDER BY tgname`;
    expect(triggers).toEqual([
      { tgname: 'audit_events_no_truncate', tgenabled: 'O' },
      { tgname: 'audit_events_no_update_delete', tgenabled: 'O' },
    ]);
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
