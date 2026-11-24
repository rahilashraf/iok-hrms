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
/** The last migration on `main` at Batch 4.3A acceptance (rahilashraf/iok-hrms#44). */
const LAST_4_3A = '20261128120000_attendance_capture';
/** This batch's own migration: the upgrade under test stops here (later batches change tables). */
const THIS_4_3B = '20261130120000_attendance_physical_jobs';

/**
 * Batch 4.3B migration (`20261130120000_attendance_physical_jobs`): an upgrade of a populated
 * Batch 4.3A database (synthetic data only). Existing evidence, exceptions and recompute requests
 * are unchanged (existing requests become pending physical work, generation 1, never processed),
 * the session, break and event constraints and guards are unchanged, the invariant view stays
 * empty, and a repeat deploy is a no-op.
 */
describe('Batch 4.3B physical-day and jobs migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.3A database without changing existing rows or 4.3A guards, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_physjobs_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_3A, env));
    const db = client(target.toString());

    // Synthetic 4.3A data: a Person, a user, a MANUAL orphan clock-out with its exception and
    // recompute request (the only evidence shape needing no device or policy rows).
    const person = randomUUID();
    const user = randomUUID();
    const event = randomUUID();
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Upgrade', 'synthetic|upgrade', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`jobs.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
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
              'EVENT', ${event}::uuid, now())`;
    const fingerprint = async () =>
      db.$queryRaw<{ p: string; e: string; x: string; r: string }[]>`
        SELECT (SELECT md5(string_agg(id::text || version, ',' ORDER BY id)) FROM persons) AS p,
               (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_events t) AS e,
               (SELECT md5(string_agg(t::text, ',' ORDER BY id)) FROM attendance_exceptions t) AS x,
               (SELECT md5(string_agg(id::text || person_id || local_date || reason || coalesce(source_ref::text, '')
                         || created_at || coalesce(processed_at::text, 'null'), ',' ORDER BY id))
                FROM attendance_recompute_requests) AS r`;
    // The 4.3A constraints and guard functions that must not change.
    const guards = async () =>
      db.$queryRaw<{ c: string; f: string }[]>`
        SELECT (SELECT md5(string_agg(conrelid::regclass::text || conname || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text, conname))
                FROM pg_constraint
                WHERE conrelid IN ('attendance_events'::regclass, 'timed_sessions'::regclass,
                                   'session_breaks'::regclass, 'attendance_exceptions'::regclass,
                                   'attendance_request_keys'::regclass, 'kiosk_devices'::regclass,
                                   'attendance_identities'::regclass)) AS c,
               (SELECT md5(string_agg(proname || prosrc, ',' ORDER BY proname)) FROM pg_proc
                WHERE proname IN ('attendance_event_insert_guard', 'attendance_append_only',
                                  'attendance_no_delete', 'timed_session_guard',
                                  'attendance_request_key_guard', 'attendance_local_date')) AS f`;
    const before = await fingerprint();
    const guardsBefore = await guards();

    cleanups.push(await deployMigrationsThrough(THIS_4_3B, env));
    expect(await fingerprint()).toEqual(before);
    expect(await guards()).toEqual(guardsBefore);

    // Existing requests are pending physical work (generation 1), never processed.
    expect(
      await db.$queryRaw`SELECT physical_generation, physical_processed_generation, processed_at
                         FROM attendance_recompute_requests`,
    ).toEqual([{ physical_generation: 1, physical_processed_generation: 0, processed_at: null }]);
    // The new tables start empty.
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_days`).toEqual([{ n: 0 }]);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_job_runs`).toEqual([
      { n: 0 },
    ]);
    // The relaxed request guard still refuses rewriting the subject and decreasing generations.
    await expect(
      db.$executeRaw`UPDATE attendance_recompute_requests SET person_id = ${randomUUID()}::uuid`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE attendance_recompute_requests SET physical_generation = 0`,
    ).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM attendance_recompute_requests`).rejects.toThrow();
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    // Later migrations (Batch 4.4 onwards) still apply on top, and a repeat deploy is a no-op.
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
