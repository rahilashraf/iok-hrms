import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import {
  createScratchDatabase,
  dropDatabase,
  type ScratchDatabase,
} from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration of Batch 3.1A (merged in PR #27). */
const LAST_3_1A = '20261116170000_schedule_cancellation_category';
/** The Batch 3.1B slot migration, before the R-M3 slot-management migration. */
const SLOTS = '20261117120000_responsibility_slots';

/**
 * Batch 3.1B migration (`20261117120000_responsibility_slots`): fresh install with the slot
 * tables, I8/I9 constraints, triggers and the extended invariant view; a repeat deploy; and an
 * upgrade of a populated Batch 3.1A database in which no existing row changes; and the R-M3
 * slot-management migration (adult holders upgrade, a protected holder stops it). Disposable
 * `…_test` databases only, non-superuser owner.
 */
describe('responsibility slots migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('slotfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: slot tables, I8/I9 constraints, triggers and view; seeds nothing', async () => {
    for (const table of ['responsibility_slots', 'responsibility_slot_revisions']) {
      expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([
        { n: 0 },
      ]);
      await expect(db.$executeRawUnsafe(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(
        /never deleted|append-only/,
      );
    }
    expect(
      await db.$queryRaw`SELECT conname, condeferrable FROM pg_constraint
        WHERE conname IN ('responsibility_slots_key', 'shift_occurrences_slot_assignment_key',
                          'shift_occurrences_slot_origin_check') ORDER BY 1`,
    ).toEqual([
      { conname: 'responsibility_slots_key', condeferrable: false },
      { conname: 'shift_occurrences_slot_assignment_key', condeferrable: false },
      { conname: 'shift_occurrences_slot_origin_check', condeferrable: false },
    ]);
    expect(
      await db.$queryRaw`SELECT tgname AS t, tginitdeferred AS deferred FROM pg_trigger
        WHERE NOT tgisinternal AND (tgname LIKE 'responsibility_slot%' OR tgname = 'shift_occurrences_slot_check')
        ORDER BY 1`,
    ).toEqual([
      { t: 'responsibility_slot_revisions_append_only', deferred: false },
      { t: 'responsibility_slot_revisions_no_truncate', deferred: false },
      { t: 'responsibility_slots_commit_check', deferred: true },
      { t: 'responsibility_slots_guard', deferred: false },
      { t: 'responsibility_slots_no_delete', deferred: false },
      { t: 'responsibility_slots_no_truncate', deferred: false },
      { t: 'shift_occurrences_slot_check', deferred: true },
    ]);
    // No Option B advisory locks in the slot functions (R10: lock the slot row, then search).
    expect(
      await db.$queryRaw`SELECT proname FROM pg_proc
        WHERE proname IN ('responsibility_slot_integrity', 'shift_occurrence_slot_check',
                          'responsibility_slot_commit_check') AND prosrc LIKE '%pg_advisory%'`,
    ).toEqual([]);
    expect(
      await db.$queryRaw`SELECT 'REASSIGNED' = ANY(enum_range(NULL::schedule_change_reason)::text[]) AS ok`,
    ).toEqual([{ ok: true }]);
    expect(
      await db.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);
  });

  it('re-deploying applies nothing', async () => {
    const before = await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: { ...process.env, ...TEST_ENV, DATABASE_URL: fresh.url },
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`).toEqual(before);
  });

  it('upgrades a populated Batch 3.1A database without changing any existing row', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_slotupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_3_1A, env));
    const prisma = client(target.toString());
    const person = '0193c000-0000-7000-8000-0000000004a1';
    const program = '0193c000-0000-7000-8000-0000000004b1';
    const position = '0193c000-0000-7000-8000-0000000004c1';
    const engagement = '0193c000-0000-7000-8000-0000000004d1';
    const assignment = '0193c000-0000-7000-8000-0000000004e1';
    const duty = '0193c000-0000-7000-8000-0000000004f1';
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Amina', 'Slot', 'amina|slot', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${person}::uuid, now())`;
    await prisma.$executeRaw`INSERT INTO programs (id, name, updated_at) VALUES (${program}::uuid, 'Synthetic Upgrade Masjid', now())`;
    await prisma.$executeRaw`INSERT INTO positions (id, title, updated_at) VALUES (${position}::uuid, 'Synthetic Imam', now())`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      VALUES (${engagement}::uuid, ${person}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;
    await prisma.$executeRaw`
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      VALUES (${assignment}::uuid, ${engagement}::uuid, ${person}::uuid, ${position}::uuid, ${program}::uuid, DATE '2026-01-01', now())`;
    // A Batch 3.1A duty with its revision snapshot.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id, origin,
          local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        VALUES (${duty}::uuid, ${assignment}::uuid, ${person}::uuid, ${program}::uuid, ${position}::uuid,
          'ONE_OFF', DATE '2027-06-01', TIME '13:15', TIME '13:45',
          TIMESTAMPTZ '2027-06-01 17:15Z', TIMESTAMPTZ '2027-06-01 17:45Z', now())`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
          program_id, position_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id, origin, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               detached, status, self_prepared, 'CREATED' FROM shift_occurrences WHERE id = ${duty}::uuid`;
    });
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || revision || version || start_at::text, ',' ORDER BY id)) FROM shift_occurrences) AS duties,
        (SELECT md5(string_agg(occurrence_id::text || revision || change_reason::text, ',' ORDER BY occurrence_id, revision)) FROM shift_occurrence_revisions) AS revisions,
        (SELECT md5(string_agg(id::text || version, ',' ORDER BY id)) FROM assignments) AS assignments,
        (SELECT md5(string_agg(key || status::text, ',' ORDER BY key)) FROM permissions
           WHERE key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(role_id::text || permission_key, ',' ORDER BY 1)) FROM role_permissions
           WHERE permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND permission_key NOT LIKE 'attendance.%') AS role_permissions`;
    const before = await fingerprint();
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT slot_id, succeeds_occurrence_id FROM shift_occurrences WHERE id = ${duty}::uuid`,
    ).toEqual([{ slot_id: null, succeeds_occurrence_id: null }]);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);
    // The upgraded 3.1A duty still changes under the extended guard and commit check.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE shift_occurrences SET label = 'renamed', revision = revision + 1,
        version = version + 1 WHERE id = ${duty}::uuid`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
          program_id, position_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared, change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id, origin, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags, label,
               detached, status, self_prepared, 'EDITED' FROM shift_occurrences WHERE id = ${duty}::uuid`;
    });
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 180_000);

  it('R-M3 slot management: upgrades adult holders unchanged; stops if a protected Person holds a slot', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const admin = client(base.toString());
    const scenario = async (ageCategory: 'KNOWN_ADULT' | 'UNKNOWN') => {
      const name = `iok_slotmgmt_${randomBytes(4).toString('hex')}_test`;
      const target = new URL(base);
      target.pathname = `/${name}`;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...TEST_ENV,
        DATABASE_URL: target.toString(),
      };
      assertSafeTestDatabase(env);
      await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
      cleanups.push(async () => {
        await dropDatabase(admin, name);
      });
      cleanups.push(await deployMigrationsThrough(SLOTS, env));
      const prisma = client(target.toString());
      const [person, program, position, engagement, assignment, slot, duty] = [
        '0193c000-0000-7000-8000-0000000005a1',
        '0193c000-0000-7000-8000-0000000005b1',
        '0193c000-0000-7000-8000-0000000005c1',
        '0193c000-0000-7000-8000-0000000005d1',
        '0193c000-0000-7000-8000-0000000005e1',
        '0193c000-0000-7000-8000-0000000005f1',
        '0193c000-0000-7000-8000-0000000005f2',
      ];
      await prisma.$executeRaw`
        INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
        VALUES (${person}::uuid, 'Synthetic', 'Holder', 'synthetic|holder', ${ageCategory}::age_category, now())`;
      await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${person}::uuid, now())`;
      await prisma.$executeRaw`INSERT INTO programs (id, name, updated_at) VALUES (${program}::uuid, 'Synthetic Masjid', now())`;
      await prisma.$executeRaw`INSERT INTO positions (id, title, updated_at) VALUES (${position}::uuid, 'Synthetic Imam', now())`;
      await prisma.$executeRaw`
        INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
        VALUES (${engagement}::uuid, ${person}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;
      await prisma.$executeRaw`
        INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
        VALUES (${assignment}::uuid, ${engagement}::uuid, ${person}::uuid, ${position}::uuid, ${program}::uuid, DATE '2026-01-01', now())`;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO responsibility_slots (id, program_id, series_key, local_date, local_start_time,
            local_end_time, start_at, end_at, updated_at)
          VALUES (${slot}::uuid, ${program}::uuid, 'salah:dhuhr', DATE '2027-06-01', TIME '13:15',
            TIME '13:45', TIMESTAMPTZ '2027-06-01 17:15Z', TIMESTAMPTZ '2027-06-01 17:45Z', now())`;
        await tx.$executeRaw`
          INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
            congregation_key, local_date, local_start_time, local_end_time, end_day_offset, start_at,
            end_at, dst_flags, work_location_id, holder_mode, status, change_reason)
          SELECT id, revision, program_id, series_key, congregation_key, local_date, local_start_time,
                 local_end_time, end_day_offset, start_at, end_at, dst_flags, work_location_id,
                 holder_mode, status, 'CREATED' FROM responsibility_slots WHERE id = ${slot}::uuid`;
        await tx.$executeRaw`
          INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
            slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
          SELECT ${duty}::uuid, ${assignment}::uuid, ${person}::uuid, ${program}::uuid,
                 ${position}::uuid, s.id, 'ONE_OFF', s.local_date, s.local_start_time,
                 s.local_end_time, s.start_at, s.end_at, now()
          FROM responsibility_slots s WHERE s.id = ${slot}::uuid`;
        await tx.$executeRaw`
          INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
            program_id, position_id, slot_id, origin, local_date, local_start_time, local_end_time,
            end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
          SELECT id, revision, assignment_id, person_id, program_id, position_id, slot_id, origin,
                 local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
                 dst_flags, detached, status, self_prepared, 'CREATED'
          FROM shift_occurrences WHERE id = ${duty}::uuid`;
      });
      const deploy = run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
        env,
        cwd: process.cwd(),
      });
      return { prisma, deploy, slot };
    };

    const adult = await scenario('KNOWN_ADULT');
    await adult.deploy;
    expect(
      await adult.prisma.$queryRaw`SELECT s.management::text AS s, r.management::text AS r
        FROM responsibility_slots s JOIN responsibility_slot_revisions r ON r.slot_id = s.id
        WHERE s.id = ${adult.slot}::uuid`,
    ).toEqual([{ s: 'PROGRAM', r: 'PROGRAM' }]);
    expect(
      await adult.prisma.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);

    const minor = await scenario('UNKNOWN');
    await expect(minor.deploy).rejects.toThrow(/slot_management preflight/);
    expect(
      await minor.prisma.$queryRaw`SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'responsibility_slots' AND column_name = 'management'`,
    ).toEqual([{ n: 0 }]);
  }, 240_000);
});
