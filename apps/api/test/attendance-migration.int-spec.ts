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
/** The last migration on `main` before Batch 4.1 (merged in rahilashraf/iok-hrms#38). */
const LAST_PHASE_3 = '20261124120000_notifications';
const TABLES = ['attendance_policies', 'attendance_policy_bindings', 'attendance_policy_revisions'];
const ID = {
  user: '0193c000-0000-7000-8000-0000000041a1',
  role: '0193c000-0000-7000-8000-0000000041b1',
};

/**
 * Phase 4, Batch 4.1 migrations (`20261125120000_attendance_enums`,
 * `20261125130000_attendance_policy_foundation`): a fresh install and an upgrade of a populated
 * Phase 3 database, with synthetic data only. The upgrade must keep every existing row, refuse
 * to activate reserved attendance permissions that a custom role already lists (until reviewed),
 * keep existing audit actors valid, and be a no-op when repeated.
 */
describe('Batch 4.1 attendance migrations (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('attfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  }, 120_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: tables, guards, constraints, view, enums and the staged DEVICE actor', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'
        AND tablename = ANY(${TABLES}) ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(TABLES);
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid = ANY(${TABLES}::regclass[]) ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual([
      'attendance_policies_guard',
      'attendance_policies_no_delete',
      'attendance_policies_no_truncate',
      'attendance_policy_bindings_commit_check',
      'attendance_policy_bindings_guard',
      'attendance_policy_bindings_insert_guard',
      'attendance_policy_bindings_no_delete',
      'attendance_policy_bindings_no_truncate',
      'attendance_policy_revisions_commit_check',
      // Batch 4.6B PR-2: a revision reaching recorded attendance needs a recalculation.
      'attendance_policy_revisions_evidence_check',
      'attendance_policy_revisions_guard',
      'attendance_policy_revisions_insert_guard',
      'attendance_policy_revisions_no_delete',
      'attendance_policy_revisions_no_truncate',
    ]);
    const exclusions = await db.$queryRaw<{ c: string }[]>`
      SELECT conname AS c FROM pg_constraint WHERE contype = 'x'
        AND conrelid = ANY(${TABLES}::regclass[]) ORDER BY 1`;
    expect(exclusions.map((r) => r.c)).toEqual([
      'attendance_policy_bindings_no_overlap',
      'attendance_policy_revisions_no_overlap',
    ]);
    expect(await db.$queryRaw`SELECT enum_range(NULL::audit_actor_type)::text[] AS v`).toEqual([
      { v: ['USER', 'SYSTEM', 'CLI', 'DEVICE'] },
    ]);
    expect(
      await db.$queryRaw`SELECT enum_range(NULL::attendance_binding_level)::text[] AS v`,
    ).toEqual([{ v: ['ASSIGNMENT', 'POSITION', 'DEPARTMENT', 'PROGRAM', 'ORGANIZATION'] }]);
    const audit = await db.$queryRaw<{ c: string }[]>`
      SELECT conname AS c FROM pg_constraint WHERE conrelid = 'audit_events'::regclass
        AND conname LIKE 'audit_events_%actor%' ORDER BY 1`;
    // Batch 4.2 (the full chain is applied): the staged DEVICE refusal is replaced by the foreign
    // key to registered kiosk devices.
    expect(audit.map((r) => r.c)).toEqual([
      'audit_events_actor_check',
      'audit_events_actor_device_id_fkey',
    ]);
    expect(
      await db.$queryRaw`SELECT count(*)::int AS n FROM attendance_invariant_violations`,
    ).toEqual([{ n: 0 }]);
  });

  it('a repeated deploy changes nothing', async () => {
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: fresh.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 60_000);

  it('upgrades a populated Phase 3 database without changing existing rows; stops for reserved custom-role permissions until reviewed', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_attupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_PHASE_3, env));
    const prisma = client(target.toString());

    // A Phase 3 installation: a user, audit events of every existing actor type, and a custom
    // role created while `attendance.read` was reserved.
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, updated_at)
      VALUES (${ID.user}::uuid, 'att.upgrade@example.test', 'Synthetic Upgrade User', 'ACTIVE', now())`;
    await prisma.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_user_id, actor_label, action, outcome, source) VALUES
        (gen_random_uuid(), 'USER', ${ID.user}::uuid, NULL, 'synthetic.user.event', 'SUCCESS', 'API'),
        (gen_random_uuid(), 'SYSTEM', NULL, 'synthetic', 'synthetic.system.event', 'SUCCESS', 'SYSTEM'),
        (gen_random_uuid(), 'CLI', NULL, 'operator', 'synthetic.cli.event', 'SUCCESS', 'CLI')`;
    await prisma.$executeRaw`
      INSERT INTO roles (id, name, kind, grantable_scopes, updated_at)
      VALUES (${ID.role}::uuid, 'Synthetic early attendance role', 'CUSTOM', ARRAY['PROGRAM']::scope_type[], now())`;
    await prisma.$executeRaw`
      INSERT INTO role_permissions (role_id, permission_key)
      VALUES (${ID.role}::uuid, 'workforce.read'), (${ID.role}::uuid, 'attendance.read')`;

    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || actor_type::text || coalesce(actor_user_id::text, '-') || coalesce(actor_label, '-') || action, ',' ORDER BY id)) FROM audit_events) AS audit,
        (SELECT md5(string_agg(id::text || email::text || status::text, ',' ORDER BY id)) FROM users) AS users,
        (SELECT md5(string_agg(key || status::text || allowed_scopes::text || description, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS other_permissions,
        (SELECT md5(string_agg(role_id::text || permission_key, ',' ORDER BY 1))
           FROM role_permissions WHERE permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(coalesce(key, '-') || name::text || version, ',' ORDER BY id)) FROM roles) AS roles`;
    const before = await fingerprint();

    // Stops: the custom role must be reviewed first. Nothing is applied.
    await expect(
      run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() }),
    ).rejects.toThrow(/custom roles already list reserved attendance permissions/);
    expect(await prisma.$queryRaw`SELECT to_regclass('attendance_policies')::text AS t`).toEqual([
      { t: null },
    ]);
    expect(
      await prisma.$queryRaw`SELECT status::text AS s FROM permissions WHERE key = 'attendance.read'`,
    ).toEqual([{ s: 'RESERVED' }]);

    // After review (the reserved permission removed from the custom role), the upgrade runs.
    const failed = await prisma.$queryRaw<{ n: string }[]>`
      SELECT migration_name AS n FROM _prisma_migrations WHERE finished_at IS NULL`;
    for (const { n } of failed) {
      await run('pnpm', ['exec', 'prisma', 'migrate', 'resolve', '--rolled-back', n], {
        env,
        cwd: process.cwd(),
      });
    }
    await prisma.$executeRaw`DELETE FROM role_permissions WHERE role_id = ${ID.role}::uuid AND permission_key = 'attendance.read'`;
    const reviewed = await fingerprint();
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(reviewed);
    expect(reviewed[0]?.audit).toBe(before[0]?.audit);
    expect(
      await prisma.$queryRaw`SELECT key, status::text AS s FROM permissions
        WHERE key LIKE 'attendance.%' OR key = 'kiosks.manage' ORDER BY key`,
    ).toEqual([
      { key: 'attendance.approve', s: 'ACTIVE' },
      { key: 'attendance.manage', s: 'ACTIVE' },
      { key: 'attendance.manage_pins', s: 'ACTIVE' },
      { key: 'attendance.policies.manage', s: 'ACTIVE' },
      { key: 'attendance.read', s: 'ACTIVE' },
      { key: 'attendance.reopen', s: 'ACTIVE' },
      { key: 'kiosks.manage', s: 'ACTIVE' },
    ]);
    // New role grants only for OWNER and ADMIN; never a custom role.
    expect(
      await prisma.$queryRaw`SELECT coalesce(r.key, r.name::text) AS role, rp.permission_key AS k
        FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
        WHERE rp.permission_key IN ('attendance.manage_pins', 'attendance.reopen', 'attendance.policies.manage')
        ORDER BY 1, 2`,
    ).toEqual([
      { role: 'ADMIN', k: 'attendance.manage_pins' },
      { role: 'ADMIN', k: 'attendance.policies.manage' },
      { role: 'OWNER', k: 'attendance.manage_pins' },
      { role: 'OWNER', k: 'attendance.policies.manage' },
      { role: 'OWNER', k: 'attendance.reopen' },
    ]);
    // Existing audit rows keep their actors; none is a DEVICE.
    expect(
      await prisma.$queryRaw`SELECT actor_type::text AS t, count(*)::int AS n, count(actor_device_id)::int AS d
        FROM audit_events GROUP BY 1 ORDER BY 1`,
    ).toEqual([
      { t: 'CLI', n: 1, d: 0 },
      { t: 'SYSTEM', n: 1, d: 0 },
      { t: 'USER', n: 1, d: 0 },
    ]);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM attendance_invariant_violations`,
    ).toEqual([{ n: 0 }]);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 240_000);
});
