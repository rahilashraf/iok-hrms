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
  type ScratchDatabase,
  dropDatabase,
} from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration released with Batch 2.5 (Batch 2.6 added none). */
const LAST_BATCH_2_6 = '20261108130000_user_person_link';
/** The migration before the PRIMARY and duplicate guard (merge review). */
const BEFORE_PRIMARY_GUARD = '20261109130000_program_oversight_overlap_lock';

/**
 * Batch 2.7 migration (`20261109120000_supervision_oversight`): fresh install with every table,
 * constraint and guard; repeat deploy; and upgrade of a populated Batch 2.6 database in which
 * NO existing row changes (no permission, role, grant, Person, engagement, assignment or
 * revision). Disposable `…_test` databases only.
 */
describe('supervision and oversight migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('supfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh with the tables, constraints and triggers, and is idempotent', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables
      WHERE schemaname = 'public' AND tablename IN ('supervision_relationships', 'program_oversight')
      ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(['program_oversight', 'supervision_relationships']);
    const constraints = await db.$queryRaw<{ c: string }[]>`
      SELECT conname AS c FROM pg_constraint
      WHERE conrelid IN ('supervision_relationships'::regclass, 'program_oversight'::regclass)
        AND contype = 'c' ORDER BY 1`;
    expect(constraints.map((r) => r.c)).toEqual([
      'program_oversight_dates_check',
      'program_oversight_status_check',
      'supervision_dates_check',
      'supervision_not_self_check',
      'supervision_status_check',
      'supervision_target_check',
    ]);
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid IN ('supervision_relationships'::regclass, 'program_oversight'::regclass)
      ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual([
      'program_oversight_guard',
      'program_oversight_no_delete',
      'program_oversight_no_truncate',
      'supervision_relationships_guard',
      'supervision_relationships_no_delete',
      'supervision_relationships_no_truncate',
    ]);
    const indexes = await db.$queryRaw<{ i: string }[]>`
      SELECT indexname AS i FROM pg_indexes
      WHERE tablename IN ('supervision_relationships', 'program_oversight') ORDER BY 1`;
    expect(indexes.map((r) => r.i)).toEqual([
      'program_oversight_open_key',
      'program_oversight_person_idx',
      'program_oversight_pkey',
      'program_oversight_program_idx',
      'supervision_assignment_idx',
      'supervision_relationships_pkey',
      'supervision_supervisee_idx',
      'supervision_supervisor_idx',
    ]);
    // No permission, role or grant is created by this batch (designations confer nothing).
    const supervisionPermissions = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM permissions WHERE key LIKE '%supervis%' OR key LIKE '%oversight%'`;
    expect(supervisionPermissions).toEqual([{ n: 0 }]);
    const before = await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: fresh.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`).toEqual(before);
  });

  it('upgrades a populated Batch 2.6 database without changing any existing row', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_supupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_6, env));
    const prisma = client(target.toString());
    // Synthetic Batch 2.6 data: two Persons, an engagement and an assignment, and a revision.
    const p1 = '0193c000-0000-7000-8000-0000000000a1';
    const p2 = '0193c000-0000-7000-8000-0000000000a2';
    const program = '0193c000-0000-7000-8000-0000000000b1';
    const position = '0193c000-0000-7000-8000-0000000000b2';
    const engagement = '0193c000-0000-7000-8000-0000000000c1';
    const assignment = '0193c000-0000-7000-8000-0000000000d1';
    for (const [id, family] of [
      [p1, 'UpgradeOne'],
      [p2, 'UpgradeTwo'],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
        VALUES (${id}::uuid, 'Amina', ${family}, ${`amina|${family.toLowerCase()}`}, 'KNOWN_ADULT', now())`;
      await prisma.$executeRaw`
        INSERT INTO person_protected_details (person_id, updated_at) VALUES (${id}::uuid, now())`;
    }
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at) VALUES (${program}::uuid, 'Synthetic Upgrade Program', now())`;
    await prisma.$executeRaw`
      INSERT INTO positions (id, title, updated_at) VALUES (${position}::uuid, 'Synthetic Upgrade Position', now())`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      VALUES (${engagement}::uuid, ${p1}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;
    await prisma.$executeRaw`
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      VALUES (${assignment}::uuid, ${engagement}::uuid, ${p1}::uuid, ${position}::uuid, ${program}::uuid, DATE '2026-01-01', now())`;
    await prisma.$executeRaw`
      INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision, change_kind, snapshot, subject_age_protected)
      VALUES (gen_random_uuid(), 'assignment', ${assignment}::uuid, ${p1}::uuid, ${program}::uuid, 1, 'created', '{}', false)`;
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM engagements) AS engagements,
        (SELECT md5(string_agg(id::text || status::text || version::text || program_id::text, ',' ORDER BY id)) FROM assignments) AS assignments,
        (SELECT md5(string_agg(id::text || change_kind, ',' ORDER BY id)) FROM workforce_revisions) AS revisions,
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT LIKE 'documents.%'
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND rp.permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'documents.%' AND key NOT LIKE 'schedules.%' AND key <> 'organization.manage_safeguarding' AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(key::text || name::text || version::text, ',' ORDER BY id)) FROM roles) AS roles,
        (SELECT count(*)::text FROM user_role_grants) AS grants`;
    const before = await fingerprint();

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM supervision_relationships`,
    ).toEqual([{ n: 0 }]);
    // The upgraded database accepts supervision of existing work, and its guards apply to it.
    await prisma.$executeRaw`
      INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
      VALUES (gen_random_uuid(), ${p2}::uuid, ${assignment}::uuid, 'PRIMARY', DATE '2026-02-01')`;
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
        VALUES (gen_random_uuid(), ${p1}::uuid, ${assignment}::uuid, 'SECONDARY', DATE '2026-02-01')`,
    ).rejects.toThrow();
    // The Person guard now also sees open supervision.
    await expect(
      prisma.$executeRaw`UPDATE persons SET status = 'INACTIVE' WHERE id = ${p2}::uuid`,
    ).rejects.toThrow();
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });

  it('the PRIMARY guard migration refuses existing violations, then applies once they are resolved', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_supprimary_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(BEFORE_PRIMARY_GUARD, env));
    const prisma = client(target.toString());
    const [t, s1, s2] = [
      '0193c000-0000-7000-8000-0000000000e1',
      '0193c000-0000-7000-8000-0000000000e2',
      '0193c000-0000-7000-8000-0000000000e3',
    ];
    for (const id of [t, s1, s2]) {
      await prisma.$executeRaw`
        INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
        VALUES (${id}::uuid, 'Amina', ${`Primary${id.slice(-2)}`}, ${`amina|primary${id.slice(-2)}`}, 'KNOWN_ADULT', now())`;
    }
    // Possible before this migration: two overlapping PRIMARY supervisors of one Person.
    await prisma.$executeRaw`
      INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date)
      VALUES ('0193c000-0000-7000-8000-0000000000f1', ${s1}::uuid, ${t}::uuid, 'PRIMARY', DATE '2026-01-01'),
             ('0193c000-0000-7000-8000-0000000000f2', ${s2}::uuid, ${t}::uuid, 'PRIMARY', DATE '2026-03-01')`;
    const before = await prisma.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`;
    await expect(
      run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() }),
    ).rejects.toThrow(/existing supervision relationships overlap/);
    // Nothing applied: the failed migration is recorded as failed, the data is untouched.
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM supervision_relationships WHERE status = 'ACTIVE'`,
    ).toEqual([{ n: 2 }]);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL`,
    ).toEqual(before);
    // Resolve explicitly (end the first the day before the second starts), mark the failed
    // attempt rolled back, and deploy again.
    await prisma.$executeRaw`
      UPDATE supervision_relationships SET end_date = DATE '2026-02-28', version = version + 1
      WHERE id = '0193c000-0000-7000-8000-0000000000f1'`;
    await run(
      'pnpm',
      [
        'exec',
        'prisma',
        'migrate',
        'resolve',
        '--rolled-back',
        '20261109140000_supervision_primary_overlap_guard',
      ],
      { env, cwd: process.cwd() },
    );
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    // Now enforced: a third overlapping PRIMARY is refused.
    await expect(
      prisma.$executeRaw`
        INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date)
        VALUES (gen_random_uuid(), ${s1}::uuid, ${t}::uuid, 'PRIMARY', DATE '2026-06-01')`,
    ).rejects.toThrow(/overlapping/);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });
});
