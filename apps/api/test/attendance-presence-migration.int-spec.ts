import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { dropDatabase } from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration on `main` at Batch 4.3B acceptance (rahilashraf/iok-hrms#45). */
const LAST_4_3B = '20261130120000_attendance_physical_jobs';
/** This batch's migration (later batches replace some of the guards checked here). */
const THIS_4_4 = '20261201120000_presence_confirmations';

/**
 * Batch 4.4 migration (`20261201120000_presence_confirmations`): an upgrade of a populated
 * Batch 4.3B database (synthetic data only). Existing evidence, exceptions, recompute requests,
 * physical days and job status are unchanged; the 4.3A/4.3B session, break, request-key, queue
 * and day guards are byte-identical; the two replaced guards keep every earlier rule; the
 * activation boundary is the migration instant; the invariant view stays empty; a repeat deploy
 * is a no-op.
 */
describe('Batch 4.4 presence confirmation migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.3B database without changing existing rows or unrelated guards, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_presence_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_3B, env));
    const db = client(target.toString());

    // Synthetic 4.3B data: evidence, exception, a processed physical generation, a day row and
    // job status.
    const person = randomUUID();
    const other = randomUUID();
    const user = randomUUID();
    const event = randomUUID();
    for (const [id, family] of [
      [person, 'Upgrade'],
      [other, 'Other'],
    ] as const) {
      await db.$executeRaw`
        INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
        VALUES (${id}::uuid, 'Synthetic', ${family}, ${`synthetic|${family.toLowerCase()}`}, 'KNOWN_ADULT', now())`;
    }
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`presence.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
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
    await db.$executeRaw`
      INSERT INTO attendance_job_runs (job, last_succeeded_at, total_processed)
      VALUES ('MISSING_CLOCK_OUT_DETECTION', now(), 3), ('PHYSICAL_RECOMPUTE', now(), 1),
             ('SHORT_LIVED_CLEANUP', now(), 0)`;

    const fingerprint = async () =>
      db.$queryRaw<Record<string, string>[]>`
        SELECT (SELECT md5(string_agg(id::text || version, ',' ORDER BY id)) FROM persons) AS p,
               (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_events t) AS e,
               (SELECT md5(string_agg(concat_ws('|', id, person_id, local_date, type, severity, status,
                         owner_program_id, event_id, session_id, break_id, occurrence_id, dedupe_key,
                         details, version, created_at), ',' ORDER BY id)) FROM attendance_exceptions) AS x,
               (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_recompute_requests t) AS r,
               (SELECT md5(string_agg(t::text, ',' ORDER BY person_id)) FROM attendance_days t) AS d,
               (SELECT md5(string_agg(t::text, ',' ORDER BY job)) FROM attendance_job_runs t) AS j`;
    // Guards and constraints that Batch 4.4 must not touch.
    const untouched = async () =>
      db.$queryRaw<{ c: string; f: string }[]>`
        SELECT (SELECT md5(string_agg(conrelid::regclass::text || conname || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text, conname))
                FROM pg_constraint
                WHERE conrelid IN ('attendance_events'::regclass, 'timed_sessions'::regclass,
                                   'session_breaks'::regclass, 'attendance_request_keys'::regclass,
                                   'attendance_recompute_requests'::regclass, 'attendance_days'::regclass,
                                   'kiosk_devices'::regclass, 'attendance_identities'::regclass,
                                   'shift_occurrences'::regclass, 'coverage_assignments'::regclass)) AS c,
               (SELECT md5(string_agg(proname || prosrc, ',' ORDER BY proname)) FROM pg_proc
                WHERE proname IN ('attendance_append_only', 'attendance_no_delete', 'timed_session_guard',
                                  'attendance_request_key_guard', 'attendance_local_date',
                                  'attendance_recompute_request_guard')) AS f`;
    const before = await fingerprint();
    const untouchedBefore = await untouched();

    const startedAt = Date.now();
    cleanups.push(await deployMigrationsThrough(THIS_4_4, env));
    expect(await fingerprint()).toEqual(before);
    expect(await untouched()).toEqual(untouchedBefore);
    expect(await db.$queryRaw`SELECT confirmation_id FROM attendance_exceptions`).toEqual([
      { confirmation_id: null },
    ]);

    // New: no confirmations; the activation boundary is the migration instant.
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM presence_confirmations`).toEqual([
      { n: 0 },
    ]);
    const [wm] = await db.$queryRaw<{ job: string; activated_at: Date; watermark: Date }[]>`
      SELECT job, activated_at, watermark FROM attendance_job_watermarks`;
    expect(wm?.job).toBe('PRESENCE_NOT_CONFIRMED_DETECTION');
    expect(wm?.activated_at.getTime()).toBe(wm?.watermark.getTime());
    expect(Math.abs((wm?.activated_at.getTime() ?? 0) - startedAt)).toBeLessThan(120_000);

    // The replaced guards keep their earlier rules.
    await expect(
      db.$executeRaw`
        INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key)
        VALUES (${randomUUID()}::uuid, ${other}::uuid, current_date, 'MISSING_CLOCK_IN', 'REVIEW',
                ${event}::uuid, ${`x:${randomUUID()}`})`,
    ).rejects.toThrow(/own Person/);
    await expect(
      db.$executeRaw`UPDATE attendance_exceptions SET details = '{"x":1}'`,
    ).rejects.toThrow(/never changes/);
    await expect(
      db.$executeRaw`
        INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
          actor_user_id, reason)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'CLOCK_IN', 'MANUAL', now(), now(),
                attendance_local_date(now()) + 1, ${user}::uuid, 'Synthetic')`,
    ).rejects.toThrow(/local date/);
    // The job status accepts the new job and still refuses an unknown one; the watermark only
    // moves forward.
    await db.$executeRaw`INSERT INTO attendance_job_runs (job) VALUES ('PRESENCE_NOT_CONFIRMED_DETECTION')`;
    await expect(
      db.$executeRaw`INSERT INTO attendance_job_runs (job) VALUES ('OTHER')`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE attendance_job_watermarks SET activated_at = activated_at + interval '1 second'`,
    ).rejects.toThrow(/never changes/);
    await expect(db.$executeRaw`DELETE FROM attendance_job_watermarks`).rejects.toThrow();
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    // Later migrations (Batch 4.5A onwards) still apply on top, and a repeat deploy is a no-op.
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
