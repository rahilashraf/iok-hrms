import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PhysicalRecomputeJob } from '../src/attendance-jobs/physical-recompute.job.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { dropDatabase } from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration on `main` at Batch 4.5A acceptance (rahilashraf/iok-hrms#47). */
const LAST_4_5A = '20261202130000_attendance_derivation';

/**
 * Batch 4.5B-1 migration (`20261203120000_attendance_recompute_reasons`): an upgrade of a
 * populated Batch 4.5A database (synthetic data only) with evidence and a pending request.
 * The new reasons are added, every existing value and row is unchanged, the pending-date index
 * exists, the request guard still refuses changing a processed request, the pending request is
 * derived by the consumer after the upgrade, and a repeat deploy is a no-op.
 */
describe('Batch 4.5B-1 recompute reasons migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.5A database without changing existing rows, keeps the queue working, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_triggers_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_5A, env));
    const db = client(target.toString());

    // Synthetic 4.5A data: evidence with its exception and a pending request.
    const person = randomUUID();
    const user = randomUUID();
    const event = randomUUID();
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Upgrade', 'synthetic|upgrade', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`triggers.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
    await db.$executeRaw`
      INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
        actor_user_id, reason)
      VALUES (${event}::uuid, ${person}::uuid, 'CLOCK_OUT', 'MANUAL', now() - interval '1 hour', now(),
              attendance_local_date(now() - interval '1 hour'), ${user}::uuid, 'Synthetic upgrade')`;
    await db.$executeRaw`
      INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, details)
      VALUES (${randomUUID()}::uuid, ${person}::uuid, attendance_local_date(now() - interval '1 hour'),
              'MISSING_CLOCK_IN', 'REVIEW', ${event}::uuid, ${`MISSING_CLOCK_IN:${event}`}, '{}')`;
    await db.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref, created_at)
      VALUES (${randomUUID()}::uuid, ${person}::uuid, attendance_local_date(now() - interval '1 hour'),
              'EVENT', ${event}::uuid, now() - interval '1 minute')`;
    const before = await db.$queryRaw<unknown[]>`
      SELECT id, person_id, local_date, reason::text, source_ref, created_at, processed_at,
             physical_generation FROM attendance_recompute_requests ORDER BY id`;

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    // The rows are unchanged; the enum gained exactly the later values (4.5B-1, 4.6B and 4.6C), in order.
    expect(
      await db.$queryRaw`
        SELECT id, person_id, local_date, reason::text, source_ref, created_at, processed_at,
               physical_generation FROM attendance_recompute_requests ORDER BY id`,
    ).toEqual(before);
    const labels = await db.$queryRaw<{ l: string }[]>`
      SELECT enumlabel AS l FROM pg_enum
      WHERE enumtypid = 'attendance_recompute_reason'::regtype ORDER BY enumsortorder`;
    expect(labels.map((r) => r.l)).toEqual([
      'EVENT',
      'PUBLICATION',
      'OVERLAP_REVOKED',
      'ASSIGNMENT_CHANGED',
      'RECALCULATION',
      'OVERLAP_AUTHORIZED',
      'POLICY_CHANGED',
      'ALLOCATION_DECISION',
    ]);
    const index = await db.$queryRaw<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
      WHERE indexname = 'attendance_recompute_requests_pending_date_idx'`;
    expect(index[0]?.def).toMatch(/\(local_date\) WHERE \(processed_at IS NULL\)/);
    // A new reason is usable; the one-pending-per-Person-day key still holds (it joins).
    await db.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
      VALUES (${randomUUID()}::uuid, ${person}::uuid, attendance_local_date(now() - interval '1 hour'),
              'POLICY_CHANGED', now())
      ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE
        SET physical_generation = attendance_recompute_requests.physical_generation + 1`;
    expect(
      await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_recompute_requests`,
    ).toEqual([{ n: 1 }]);

    // The consumer derives it; a processed request then never changes.
    const consumer = new PhysicalRecomputeJob(
      db as unknown as PrismaService,
      new ManualClock(Date.now()),
      50,
    );
    expect(await consumer.run()).toMatchObject({ processed: 1, failed: 0 });
    await expect(
      db.$executeRaw`UPDATE attendance_recompute_requests SET processed_at = now() + interval '1 day'`,
    ).rejects.toThrow(/never changes/);
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
