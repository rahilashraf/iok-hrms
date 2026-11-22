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
/** The last migration released before Phase 3, Batch 3.1A. */
const LAST_PHASE_2 = '20261115120000_credential_provenance';
const SCHEDULING_TABLES = [
  'schedule_exceptions',
  'schedule_template_revisions',
  'schedule_templates',
  'shift_occurrence_revisions',
  'shift_occurrences',
];

/**
 * Batch 3.1A migrations (`btree_gist`, scheduling core, lifecycle guards, invariant view,
 * schedule permission activation): fresh install, a repeat deploy, and an upgrade of a
 * populated Phase 2 database in which the ONLY changes are the new (empty) scheduling tables,
 * the `schedules.read`/`schedules.manage` status and description, and new guards. Applied by
 * the same non-superuser owner as every other migration. Disposable `…_test` databases only.
 */
describe('core scheduling migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('schedfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: tables, deferrable exclusions, guards, view; seeds nothing', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'
        AND tablename = ANY(${SCHEDULING_TABLES}) ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(SCHEDULING_TABLES);
    for (const table of SCHEDULING_TABLES) {
      expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([
        { n: 0 },
      ]);
    }
    expect(
      await db.$queryRaw`SELECT extname FROM pg_extension WHERE extname = 'btree_gist'`,
    ).toEqual([{ extname: 'btree_gist' }]);
    const exclusions = await db.$queryRaw<
      { conname: string; condeferrable: boolean; condeferred: boolean }[]
    >`SELECT conname, condeferrable, condeferred FROM pg_constraint WHERE contype = 'x' ORDER BY 1`;
    expect(exclusions).toEqual([
      // Phase 4, Batch 4.1 (AI7, AI8): attendance policy bindings and revisions never overlap.
      // Batch 4.1A: assignment context intervals never overlap (immediate, not deferrable).
      {
        conname: 'assignment_context_history_no_overlap',
        condeferrable: false,
        condeferred: false,
      },
      {
        conname: 'attendance_policy_bindings_no_overlap',
        condeferrable: false,
        condeferred: false,
      },
      {
        conname: 'attendance_policy_revisions_no_overlap',
        condeferrable: false,
        condeferred: false,
      },
      // Batch 3.4B (R2 I3–I5, R12.4): coverage requests and coverage, working and published.
      ...[
        'coverage_assignments_published_requirement_no_overlap',
        'coverage_assignments_published_substitute_no_overlap',
        'coverage_assignments_requirement_no_overlap',
        'coverage_assignments_substitute_no_overlap',
        'coverage_requirements_no_overlap',
        'coverage_requirements_published_no_overlap',
      ].map((conname) => ({ conname, condeferrable: true, condeferred: true })),
      // Batch 3.3 (O4): non-overlapping ACTIVE TEMPORARY authorization ranges per pair.
      {
        conname: 'overlap_authorizations_temporary_key',
        condeferrable: false,
        condeferred: false,
      },
      { conname: 'responsibility_slots_key', condeferrable: false, condeferred: false },
      // Phase 4, Batch 4.3A (AI3, AI4): a Person's non-void timed sessions, and a session's
      // breaks, never overlap (immediate: capture relies on them inside its transaction).
      { conname: 'session_breaks_no_overlap', condeferrable: false, condeferred: false },
      {
        conname: 'shift_occurrences_assignment_no_overlap',
        condeferrable: true,
        condeferred: true,
      },
      { conname: 'shift_occurrences_published_no_overlap', condeferrable: true, condeferred: true },
      {
        conname: 'shift_occurrences_slot_assignment_key',
        condeferrable: false,
        condeferred: false,
      },
      {
        conname: 'shift_occurrences_template_date_key',
        condeferrable: false,
        condeferred: false,
      },
      { conname: 'timed_sessions_no_overlap', condeferrable: false, condeferred: false },
    ]);
    // Option A only: no scheduling function uses Option B's advisory locks.
    const functions = await db.$queryRaw<{ name: string }[]>`
      SELECT proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND (proname LIKE 'schedule%' OR proname LIKE 'shift%'
        OR proname LIKE 'assignment%schedule%') AND prosrc LIKE '%pg_advisory%'`;
    expect(functions).toEqual([]);
    const triggers = await db.$queryRaw<{ t: string; deferred: boolean }[]>`
      SELECT tgname AS t, tginitdeferred AS deferred FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid = ANY(ARRAY['schedule_templates', 'shift_occurrences',
          'schedule_template_revisions', 'shift_occurrence_revisions', 'schedule_exceptions',
          'assignments']::regclass[])
        AND (tgname LIKE 'schedule%' OR tgname LIKE 'shift%' OR tgname = 'assignments_schedule_guard')
      ORDER BY 1`;
    expect(triggers).toEqual([
      { t: 'assignments_schedule_guard', deferred: true },
      { t: 'schedule_exceptions_append_only', deferred: false },
      { t: 'schedule_exceptions_no_truncate', deferred: false },
      { t: 'schedule_template_revisions_append_only', deferred: false },
      { t: 'schedule_template_revisions_no_truncate', deferred: false },
      { t: 'schedule_templates_commit_check', deferred: true },
      { t: 'schedule_templates_guard', deferred: false },
      { t: 'schedule_templates_no_delete', deferred: false },
      { t: 'schedule_templates_no_truncate', deferred: false },
      { t: 'shift_occurrence_revisions_append_only', deferred: false },
      { t: 'shift_occurrence_revisions_no_truncate', deferred: false },
      { t: 'shift_occurrences_commit_check', deferred: true },
      // Batch 3.4B: a duty change re-checks its coverage requests and its assignment's coverage.
      { t: 'shift_occurrences_coverage_check', deferred: true },
      { t: 'shift_occurrences_guard', deferred: false },
      { t: 'shift_occurrences_no_delete', deferred: false },
      { t: 'shift_occurrences_no_truncate', deferred: false },
      // Batch 3.1B: I9 for slot duties (deferred, lock-then-search).
      { t: 'shift_occurrences_slot_check', deferred: true },
    ]);
    expect(
      await db.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);
    const permissions = await db.$queryRaw<{ key: string; status: string }[]>`
      SELECT key, status::text AS status FROM permissions WHERE key LIKE 'schedules.%' ORDER BY 1`;
    expect(permissions).toEqual([
      // Batch 3.3 (20261121120000): overlap authorization, OWNER and ADMIN (S9).
      { key: 'schedules.approve_overlap', status: 'ACTIVE' },
      { key: 'schedules.manage', status: 'ACTIVE' },
      // Batch 3.2 (20261120130000): publication, OWNER and ADMIN (S27).
      { key: 'schedules.publish', status: 'ACTIVE' },
      { key: 'schedules.read', status: 'ACTIVE' },
      // Batch 3.4B (S15).
      { key: 'schedules.read_coverage_terms', status: 'ACTIVE' },
    ]);
    // D2 (20261116170000): the structured cancellation category, guarded by CHECKs.
    expect(
      await db.$queryRaw`SELECT conname FROM pg_constraint WHERE conname LIKE '%cancellation_category_check' ORDER BY 1`,
    ).toEqual([
      { conname: 'schedule_exceptions_cancellation_category_check' },
      { conname: 'shift_occurrence_revisions_cancellation_category_check' },
    ]);
    expect(
      await db.$queryRaw`SELECT enum_range(NULL::schedule_cancellation_category)::text AS v`,
    ).toEqual([
      {
        v: '{ILLNESS,ABSENCE,SCHEDULE_CHANGE,PROGRAM_CHANGE,ASSIGNMENT_ENDED,ENTERED_IN_ERROR,OTHER}',
      },
    ]);
    for (const table of SCHEDULING_TABLES) {
      await expect(db.$executeRawUnsafe(`TRUNCATE ${table} CASCADE`), table).rejects.toThrow(
        /never deleted|append-only/,
      );
    }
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

  it('upgrades a populated Phase 2 database without changing any existing row', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_schedupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_PHASE_2, env));
    const prisma = client(target.toString());
    const person = '0193c000-0000-7000-8000-0000000003a1';
    const program = '0193c000-0000-7000-8000-0000000003b1';
    const position = '0193c000-0000-7000-8000-0000000003c1';
    const engagement = '0193c000-0000-7000-8000-0000000003d1';
    const assignment = '0193c000-0000-7000-8000-0000000003e1';
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Amina', 'Schedule', 'amina|schedule', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`
      INSERT INTO person_protected_details (person_id, updated_at) VALUES (${person}::uuid, now())`;
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at) VALUES (${program}::uuid, 'Synthetic Upgrade Program', now())`;
    await prisma.$executeRaw`
      INSERT INTO positions (id, title, updated_at) VALUES (${position}::uuid, 'Synthetic Upgrade Position', now())`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      VALUES (${engagement}::uuid, ${person}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;
    await prisma.$executeRaw`
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      VALUES (${assignment}::uuid, ${engagement}::uuid, ${person}::uuid, ${position}::uuid, ${program}::uuid, DATE '2026-01-01', now())`;
    await prisma.$executeRaw`
      INSERT INTO roles (id, name, kind, grantable_scopes, updated_at)
      VALUES ('0193c000-0000-7000-8000-0000000003f1', 'Synthetic Scheduler', 'CUSTOM', ARRAY['PROGRAM']::scope_type[], now())`;
    // A custom role may already list the reserved keys; activation must not change it.
    await prisma.$executeRaw`
      INSERT INTO role_permissions (role_id, permission_key)
      VALUES ('0193c000-0000-7000-8000-0000000003f1', 'schedules.read'),
             ('0193c000-0000-7000-8000-0000000003f1', 'schedules.manage')`;
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM engagements) AS engagements,
        (SELECT md5(string_agg(id::text || status::text || version::text || program_id::text || start_date::text || coalesce(end_date::text, '-'), ',' ORDER BY id)) FROM assignments) AS assignments,
        -- Batch 3.2 grants schedules.publish to OWNER and ADMIN (S27); asserted separately.
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND rp.permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text || description, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'schedules.%' AND key <> 'organization.manage_safeguarding' AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(key || delegable::text || allowed_scopes::text || sensitivity::text, ',' ORDER BY key))
           FROM permissions WHERE key LIKE 'schedules.%' AND key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms')) AS schedule_permission_shape,
        (SELECT md5(string_agg(coalesce(key, '-') || name::text || version::text, ',' ORDER BY id)) FROM roles) AS roles,
        (SELECT count(*)::text FROM user_role_grants) AS grants`;
    const before = await fingerprint();
    const statusBefore = await prisma.$queryRaw<{ key: string; status: string }[]>`
      SELECT key, status::text AS status FROM permissions WHERE key LIKE 'schedules.%' ORDER BY 1`;
    expect(statusBefore).toEqual([
      { key: 'schedules.manage', status: 'RESERVED' },
      { key: 'schedules.read', status: 'RESERVED' },
    ]);

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT key, status::text AS status FROM permissions WHERE key LIKE 'schedules.%' ORDER BY 1`,
    ).toEqual([
      { key: 'schedules.approve_overlap', status: 'ACTIVE' },
      { key: 'schedules.manage', status: 'ACTIVE' },
      { key: 'schedules.publish', status: 'ACTIVE' },
      { key: 'schedules.read', status: 'ACTIVE' },
      // Batch 3.4B (S15).
      { key: 'schedules.read_coverage_terms', status: 'ACTIVE' },
    ]);
    // The only new role grants: schedules.publish for OWNER and ADMIN (S27); never a custom role.
    expect(
      await prisma.$queryRaw`SELECT coalesce(r.key, r.name::text) AS role FROM role_permissions rp
        JOIN roles r ON r.id = rp.role_id WHERE rp.permission_key = 'schedules.publish' ORDER BY 1`,
    ).toEqual([{ role: 'ADMIN' }, { role: 'OWNER' }]);
    expect(await prisma.$queryRaw`SELECT count(*)::int AS n FROM shift_occurrences`).toEqual([
      { n: 0 },
    ]);
    // Existing assignments keep working with the new guard: with no schedules, ending one is
    // accepted exactly as before.
    await prisma.$executeRaw`
      UPDATE assignments SET end_date = DATE '2026-12-31', version = version + 1 WHERE id = ${assignment}::uuid`;
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 180_000);
});
