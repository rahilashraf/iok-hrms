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
/** The last migration on `main` at Batch 4.4 acceptance (rahilashraf/iok-hrms#46). */
const LAST_4_4 = '20261201120000_presence_confirmations';
/** This batch's last migration. */
const THIS_4_5A = '20261202130000_attendance_derivation';

/**
 * Batch 4.5A migrations (`20261202120000_attendance_derivation_enums`,
 * `20261202130000_attendance_derivation`): an upgrade of a populated Batch 4.4 database
 * (synthetic data only) with pending physical requests, physical-only days and exceptions.
 * Existing evidence, exceptions, requests and days are unchanged (the new columns are null); the
 * untouched guards are byte-identical; the replaced guards keep their earlier rules and add the
 * new ones; the pending requests are still pending and are derived by the completed consumer;
 * the invariant view stays empty; a repeat deploy is a no-op.
 */
describe('Batch 4.5A attendance derivation migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.4 database without changing existing rows, derives its pending requests, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_derivation_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_4, env));
    const db = client(target.toString());

    // Synthetic 4.4 data: evidence, an exception, a pending request whose physical generation
    // is processed (4.3B left processed_at null), a physical-only day.
    const person = randomUUID();
    const user = randomUUID();
    const event = randomUUID();
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Upgrade', 'synthetic|upgrade', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`derivation.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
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
    await db.$executeRaw`
      UPDATE attendance_recompute_requests SET physical_processed_generation = 1, physical_processed_at = now()`;
    await db.$executeRaw`
      INSERT INTO attendance_days (person_id, local_date, physical_version, session_count,
        closed_session_count, physical_minutes, break_count, break_minutes, open_session,
        unresolved_session, open_break, computed_at)
      VALUES (${person}::uuid, attendance_local_date(now() - interval '1 hour'), 1, 0, 0, 0, 0, 0,
              false, false, false, now())`;

    const fingerprint = async () =>
      db.$queryRaw<Record<string, string>[]>`
        SELECT (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_events t) AS e,
               (SELECT md5(string_agg(concat_ws('|', id, person_id, local_date, type, severity, status,
                         owner_program_id, event_id, session_id, break_id, occurrence_id, confirmation_id,
                         dedupe_key, details, version, created_at), ',' ORDER BY id)) FROM attendance_exceptions) AS x,
               (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_recompute_requests t) AS r,
               (SELECT md5(string_agg(concat_ws('|', person_id, local_date, physical_version, derivation_state,
                         session_count, closed_session_count, physical_minutes, break_count, break_minutes,
                         open_session, unresolved_session, open_break, computed_at), ',' ORDER BY person_id)) FROM attendance_days) AS d`;
    const untouched = async () =>
      db.$queryRaw<{ c: string; f: string }[]>`
        SELECT (SELECT md5(string_agg(conrelid::regclass::text || conname || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text, conname))
                FROM pg_constraint
                WHERE conrelid IN ('attendance_events'::regclass, 'timed_sessions'::regclass,
                                   'session_breaks'::regclass, 'attendance_request_keys'::regclass,
                                   'attendance_recompute_requests'::regclass, 'presence_confirmations'::regclass,
                                   'kiosk_devices'::regclass, 'shift_occurrences'::regclass,
                                   'coverage_assignments'::regclass, 'overlap_authorizations'::regclass)) AS c,
               (SELECT md5(string_agg(proname || prosrc, ',' ORDER BY proname)) FROM pg_proc
                WHERE proname IN ('attendance_append_only', 'attendance_no_delete', 'timed_session_guard',
                                  'attendance_request_key_guard', 'attendance_local_date',
                                  'presence_confirmation_guard', 'attendance_event_insert_guard')) AS f`;
    const before = await fingerprint();
    const untouchedBefore = await untouched();

    cleanups.push(await deployMigrationsThrough(THIS_4_5A, env));
    expect(await fingerprint()).toEqual(before);
    expect(await untouched()).toEqual(untouchedBefore);
    // New columns are null on every existing row; new tables are empty.
    expect(
      await db.$queryRaw`SELECT derivation_state::text AS s, derivation_hash, net_unique_ms FROM attendance_days`,
    ).toEqual([{ s: 'PHYSICAL_ONLY', derivation_hash: null, net_unique_ms: null }]);
    expect(
      await db.$queryRaw`SELECT derivation_owner_date, superseded_at FROM attendance_exceptions`,
    ).toEqual([{ derivation_owner_date: null, superseded_at: null }]);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_allocations`).toEqual([
      { n: 0 },
    ]);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_day_assignments`).toEqual([
      { n: 0 },
    ]);

    // The replaced request guard keeps the 4.3B rules and adds: fully derived only with the
    // newest physical generation.
    await expect(
      db.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = 0`,
    ).rejects.toThrow(/never decreases/);
    await db.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = physical_generation + 1`;
    await expect(
      db.$executeRaw`UPDATE attendance_recompute_requests SET processed_at = now()`,
    ).rejects.toThrow(/newest physical generation/);
    // A FULL day without its values, an allocation outside the derivation, a supersession outside
    // the derivation and a delete are all refused.
    await expect(
      db.$executeRaw`UPDATE attendance_days SET derivation_state = 'FULL'`,
    ).rejects.toThrow(/attendance_days_derivation_check/);
    await expect(
      db.$executeRaw`DELETE FROM attendance_allocations`.then(
        () =>
          db.$executeRaw`
          INSERT INTO attendance_allocations (id, person_id, owner_date, local_date, session_id, role, start_at,
            end_at, net_ms, paid_break_ms, unpaid_break_ms, unclassified_break_ms, derivation_version)
          VALUES (${randomUUID()}::uuid, ${person}::uuid, current_date, current_date, ${randomUUID()}::uuid,
            'UNSCHEDULED', now() - interval '1 hour', now(), 3600000, 0, 0, 0, 1)`,
      ),
    ).rejects.toThrow(/written only by the derivation/);
    await expect(
      db.$executeRaw`UPDATE attendance_exceptions SET status = 'SUPERSEDED', superseded_at = now(), superseded_reason = 'CAUSE_NO_LONGER_DERIVED'`,
    ).rejects.toThrow(/only the derivation supersedes/);
    await expect(db.$executeRaw`DELETE FROM attendance_days`).rejects.toThrow();
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    // The completed consumer derives the upgraded pending request (physical generation 2 now).
    // Today's consumer reads tables added by later migrations (4.6C allocation decisions), so the
    // remaining migrations are deployed first, as a real deployment would; the 4.5A assertions
    // above ran against the schema exactly through 4.5A, and none of the later migrations touches
    // the pending request.
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    const clock = new ManualClock(Date.now());
    const consumer = new PhysicalRecomputeJob(db as unknown as PrismaService, clock, 50);
    const outcome = await consumer.run();
    expect(outcome).toMatchObject({ processed: 1, failed: 0 });
    const [req] = await db.$queryRaw<{ processed: boolean; caught_up: boolean }[]>`
      SELECT processed_at IS NOT NULL AS processed,
             physical_processed_generation = physical_generation AS caught_up
      FROM attendance_recompute_requests`;
    expect(req).toEqual({ processed: true, caught_up: true });
    const [day] = await db.$queryRaw<{ s: string; net: bigint; hash_len: number }[]>`
      SELECT derivation_state::text AS s, net_unique_ms AS net, octet_length(derivation_hash) AS hash_len
      FROM attendance_days`;
    expect(day).toEqual({ s: 'FULL', net: 0n, hash_len: 32 });
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
