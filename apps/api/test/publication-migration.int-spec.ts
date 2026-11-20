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
/** The last migration of Batch 3.1B (merged in PR #28). */
const LAST_3_1B = '20261119120000_slot_protection_corrections';
const PUBLICATION_TABLES = [
  'schedule_impact_resolutions',
  'schedule_publication_items',
  'schedule_publications',
];

/**
 * Batch 3.2 migrations (`20261120120000_schedule_publication_enums`,
 * `20261120130000_schedule_publication`): fresh install (tables, append-only guards, the
 * publication-backing rule, `schedules.publish` for OWNER and ADMIN only); a repeat deploy; and
 * an upgrade of a populated Batch 3.1B database in which no existing duty, slot or revision
 * changes and the invariant view stays empty. Disposable `…_test` databases only.
 */
describe('publication migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('pubfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: empty append-only tables, guards, permission and enums', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'
        AND tablename = ANY(${PUBLICATION_TABLES}) ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(PUBLICATION_TABLES);
    for (const table of PUBLICATION_TABLES) {
      expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([
        { n: 0 },
      ]);
      await expect(db.$executeRawUnsafe(`TRUNCATE ${table} CASCADE`), table).rejects.toThrow(
        /append-only/,
      );
    }
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid = ANY(${PUBLICATION_TABLES}::regclass[]) ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual([
      'schedule_impact_resolutions_append_only',
      'schedule_impact_resolutions_no_truncate',
      'schedule_publication_items_append_only',
      'schedule_publication_items_no_truncate',
      'schedule_publications_append_only',
      'schedule_publications_no_truncate',
    ]);
    expect(
      await db.$queryRaw`SELECT key, status::text AS status, allowed_scopes::text AS scopes
                         FROM permissions WHERE key = 'schedules.publish'`,
    ).toEqual([{ key: 'schedules.publish', status: 'ACTIVE', scopes: '{ORGANIZATION,PROGRAM}' }]);
    expect(
      await db.$queryRaw`SELECT r.key AS role FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
                         WHERE rp.permission_key = 'schedules.publish' ORDER BY 1`,
    ).toEqual([{ role: 'ADMIN' }, { role: 'OWNER' }]);
    expect(
      await db.$queryRaw`SELECT enum_range(NULL::schedule_publication_kind)::text AS v`,
    ).toEqual([{ v: '{MANUAL,IMPACT_RESOLUTION,DISCARD}' }]);
    expect(
      await db.$queryRaw`SELECT 'PUBLISHED' = ANY(enum_range(NULL::schedule_change_reason)::text[]) AS a,
                                'SUCCESSION' = ANY(enum_range(NULL::occurrence_origin)::text[]) AS b`,
    ).toEqual([{ a: true, b: true }]);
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

  it('upgrades a populated Batch 3.1B database without changing any schedule row', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_pubupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_3_1B, env));
    const prisma = client(target.toString());
    const [person, program, position, engagement, assignment, slot, duty, oneOff] = [
      '0193c000-0000-7000-8000-0000000006a1',
      '0193c000-0000-7000-8000-0000000006b1',
      '0193c000-0000-7000-8000-0000000006c1',
      '0193c000-0000-7000-8000-0000000006d1',
      '0193c000-0000-7000-8000-0000000006e1',
      '0193c000-0000-7000-8000-0000000006f1',
      '0193c000-0000-7000-8000-0000000006f2',
      '0193c000-0000-7000-8000-0000000006f3',
    ];
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Publisher', 'synthetic|publisher', 'KNOWN_ADULT', now())`;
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
          end_at, dst_flags, work_location_id, holder_mode, management, status, change_reason)
        SELECT id, revision, program_id, series_key, congregation_key, local_date, local_start_time,
               local_end_time, end_day_offset, start_at, end_at, dst_flags, work_location_id,
               holder_mode, management, status, 'CREATED' FROM responsibility_slots WHERE id = ${slot}::uuid`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        SELECT ${duty}::uuid, ${assignment}::uuid, ${person}::uuid, ${program}::uuid,
               ${position}::uuid, s.id, 'ONE_OFF', s.local_date, s.local_start_time,
               s.local_end_time, s.start_at, s.end_at, now()
        FROM responsibility_slots s WHERE s.id = ${slot}::uuid`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        VALUES (${oneOff}::uuid, ${assignment}::uuid, ${person}::uuid, ${program}::uuid,
          ${position}::uuid, 'ONE_OFF', DATE '2027-06-02', TIME '09:00', TIME '10:00',
          TIMESTAMPTZ '2027-06-02 13:00Z', TIMESTAMPTZ '2027-06-02 14:00Z', now())`;
      await tx.$executeRaw`
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
          program_id, position_id, slot_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id, slot_id, origin,
               local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
               dst_flags, detached, status, self_prepared, 'CREATED'
        FROM shift_occurrences WHERE id IN (${duty}::uuid, ${oneOff}::uuid)`;
    });
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || revision || version || coalesce(published_revision::text, '-') || origin::text, ',' ORDER BY id)) FROM shift_occurrences) AS duties,
        (SELECT md5(string_agg(occurrence_id::text || revision || change_reason::text, ',' ORDER BY occurrence_id, revision)) FROM shift_occurrence_revisions) AS revisions,
        (SELECT md5(string_agg(id::text || status::text || revision || version || management::text, ',' ORDER BY id)) FROM responsibility_slots) AS slots,
        (SELECT md5(string_agg(id::text || version, ',' ORDER BY id)) FROM assignments) AS assignments,
        (SELECT md5(string_agg(key || status::text, ',' ORDER BY key)) FROM permissions WHERE key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(role_id::text || permission_key, ',' ORDER BY 1)) FROM role_permissions WHERE permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND permission_key NOT LIKE 'attendance.%') AS role_permissions`;
    const before = await fingerprint();
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);
    expect(await prisma.$queryRaw`SELECT count(*)::int AS n FROM schedule_publications`).toEqual([
      { n: 0 },
    ]);
    // After the upgrade a published revision needs its publication item (refused without one).
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE shift_occurrences SET status = 'PUBLISHED',
          revision = revision + 1, published_revision = revision + 1, published_start_at = start_at,
          published_end_at = end_at, published_live = true, version = version + 1
          WHERE id = ${oneOff}::uuid`;
        await tx.$executeRaw`
          INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
            program_id, position_id, origin, local_date, local_start_time, local_end_time,
            end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
          SELECT id, revision, assignment_id, person_id, program_id, position_id, origin, local_date,
                 local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
                 detached, status, self_prepared, 'PUBLISHED' FROM shift_occurrences WHERE id = ${oneOff}::uuid`;
      }),
    ).rejects.toThrow(/schedule_publication/);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 180_000);
});
