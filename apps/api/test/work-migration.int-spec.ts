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
/** The last migration released with Batch 2.3. */
const LAST_BATCH_2_3 = '20261106130000_employee_self_protected_details';

/**
 * Batch 2.4 migration (`20261107120000_engagements_assignments`): fresh install, repeat deploy
 * and upgrade of a populated Batch 2.3 database (only the approved catalogue row changes; no
 * Person, grant, role or history row changes). Disposable `…_test` databases only.
 */
describe('engagements and assignments migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('workfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh with the tables, constraints and triggers, and is idempotent', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE tablename IN ('engagements', 'assignments') ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(['assignments', 'engagements']);
    const constraints = await db.$queryRaw<{ c: string }[]>`
      SELECT conname AS c FROM pg_constraint
      WHERE conrelid IN ('engagements'::regclass, 'assignments'::regclass) ORDER BY 1`;
    expect(constraints.map((r) => r.c)).toEqual(
      expect.arrayContaining([
        'assignments_dates_check',
        'assignments_engagement_person_fkey',
        'assignments_program_id_fkey',
        'assignments_status_check',
        'engagements_dates_check',
        'engagements_kind_employer_check',
        'engagements_status_check',
      ]),
    );
    // The composite foreign key targets this unique index.
    expect(
      await db.$queryRaw`SELECT indexname FROM pg_indexes WHERE indexname = 'engagements_id_person_key'`,
    ).toEqual([{ indexname: 'engagements_id_person_key' }]);
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid IN ('engagements'::regclass, 'assignments'::regclass, 'positions'::regclass) ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual([
      'assignments_containment_guard',
      // Batch 4.1A (H1-H3): the assignment context history is written and checked with every
      // creation and position or program change; a position change needs its revision.
      'assignments_context_commit_check',
      'assignments_context_created',
      'assignments_context_transition',
      // Batch 3.4B: an assignment change may not strand coverage it provides (S1, R4.3).
      'assignments_coverage_guard',
      'assignments_lifecycle_guard',
      'assignments_no_delete',
      'assignments_no_truncate',
      'assignments_position_revision_guard',
      // Batch 3.1A: an assignment change must not strand schedules (deferred backstop).
      'assignments_schedule_guard',
      // Batch 2.7: an assignment change re-validates its supervision.
      'assignments_supervision_guard',
      // Batch 2.8 review R1: a program change commits only with its transfer revision.
      'assignments_transfer_revision_guard',
      'engagements_containment_guard',
      'engagements_lifecycle_guard',
      'engagements_no_delete',
      'engagements_no_truncate',
      'positions_deactivation_guard',
      'positions_no_delete',
      'positions_no_truncate',
    ]);
    // No exclusion constraint prohibits overlapping engagements (P15).
    const exclusions = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_constraint WHERE contype = 'x'
        AND conrelid IN ('engagements'::regclass, 'assignments'::regclass)`;
    expect(Number(exclusions[0]?.n)).toBe(0);
    const before = await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: fresh.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`).toEqual(before);
  });

  it('upgrades a populated Batch 2.3 database, changing only assignments.manage to ACTIVE', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_workupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_3, env));
    const prisma = client(target.toString());
    // Synthetic Batch 2.3 data: a Person with protected details and a revision.
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES ('0193c000-0000-7000-8000-000000000001', 'Amina', 'Upgrade', 'amina|upgrade', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`
      INSERT INTO person_protected_details (person_id, updated_at)
      VALUES ('0193c000-0000-7000-8000-000000000001', now())`;
    await prisma.$executeRaw`
      INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, revision, change_kind, snapshot, subject_age_protected)
      VALUES (gen_random_uuid(), 'person', '0193c000-0000-7000-8000-000000000001',
              '0193c000-0000-7000-8000-000000000001', 1, 'created', '{}', false)`;
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || version::text || age_category::text, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(id::text || change_kind, ',' ORDER BY id)) FROM workforce_revisions) AS revisions,
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT LIKE 'documents.%'
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND rp.permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text, ',' ORDER BY key))
           FROM permissions WHERE key <> 'assignments.manage' AND key NOT LIKE 'documents.%' AND key NOT LIKE 'schedules.%' AND key <> 'organization.manage_safeguarding' AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage')
           AS other_permissions,
        (SELECT md5(string_agg(key::text || name::text || version::text, ',' ORDER BY id)) FROM roles) AS roles`;
    const before = await fingerprint();
    const statusOf = async () =>
      (
        await prisma.$queryRaw<
          { s: string }[]
        >`SELECT status::text AS s FROM permissions WHERE key = 'assignments.manage'`
      )[0]?.s;
    expect(await statusOf()).toBe('RESERVED');

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    expect(await fingerprint()).toEqual(before);
    expect(await statusOf()).toBe('ACTIVE');
    expect(await prisma.$queryRaw`SELECT count(*)::int AS n FROM engagements`).toEqual([{ n: 0 }]);
    // The existing Person can be given work and deactivated only without open work.
    await prisma.$executeRaw`UPDATE persons SET status = 'INACTIVE' WHERE id = '0193c000-0000-7000-8000-000000000001'`;
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });
});
