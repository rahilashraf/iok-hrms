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
/** The last migration released with Batch 2.4. */
const LAST_BATCH_2_4 = '20261107120000_engagements_assignments';

/**
 * Batch 2.5 migrations (`20261108120000_account_unlinked_reason`, then
 * `20261108130000_user_person_link`): fresh install, repeat deploy, and upgrade of a populated
 * Batch 2.4 database in which every account stays unlinked and no account, grant, role,
 * permission or Person row changes. Disposable `…_test` databases only.
 */
describe('account link migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('linkfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: nullable unique person_id, restricting foreign key, guard, enum value; idempotent', async () => {
    expect(
      await db.$queryRaw`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'person_id'`,
    ).toEqual([{ data_type: 'uuid', is_nullable: 'YES', column_default: null }]);
    expect(
      await db.$queryRaw`SELECT indexdef FROM pg_indexes WHERE indexname = 'users_person_id_key'`,
    ).toEqual([
      {
        indexdef: 'CREATE UNIQUE INDEX users_person_id_key ON public.users USING btree (person_id)',
      },
    ]);
    expect(
      await db.$queryRaw`
        SELECT confrelid::regclass::text AS target, confdeltype::text AS on_delete, confupdtype::text AS on_update
        FROM pg_constraint WHERE conname = 'users_person_id_fkey'`,
    ).toEqual([{ target: 'persons', on_delete: 'r', on_update: 'r' }]);
    expect(
      await db.$queryRaw`SELECT tgname FROM pg_trigger WHERE tgrelid = 'users'::regclass
        AND tgname = 'users_person_link_guard'`,
    ).toEqual([{ tgname: 'users_person_link_guard' }]);
    expect(
      await db.$queryRaw<{ v: string }[]>`
        SELECT enumlabel AS v FROM pg_enum
        WHERE enumtypid = 'grant_revocation_reason'::regtype ORDER BY enumsortorder`,
    ).toEqual([{ v: 'REVOKED' }, { v: 'ACCOUNT_DEACTIVATED' }, { v: 'ACCOUNT_UNLINKED' }]);
    // No personnel field is copied into users.
    const columns = await db.$queryRaw<{ c: string }[]>`
      SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'users'`;
    expect(columns.map((r) => r.c)).not.toEqual(expect.arrayContaining(['legal_given_names']));
    expect(columns.map((r) => r.c).filter((c) => /birth|age|legal|phone/.test(c))).toEqual([]);
    const before = await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: fresh.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM _prisma_migrations`).toEqual(before);
  });

  it('upgrades a populated Batch 2.4 database: every account unlinked, nothing else changed', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_linkupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_4, env));
    const prisma = client(target.toString());
    // Synthetic Batch 2.4 data: accounts (active, invited, deactivated with an ended grant),
    // grants, and a Person with an engagement.
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, version, updated_at) VALUES
        ('0193c000-0000-7000-8000-0000000000a1', 'active.upgrade@example.test', 'Synthetic Active', 'ACTIVE', 'PASSWORD_SET', 3, now()),
        ('0193c000-0000-7000-8000-0000000000a2', 'invited.upgrade@example.test', 'Synthetic Invited', 'INVITED', 'NONE', 1, now()),
        ('0193c000-0000-7000-8000-0000000000a3', 'gone.upgrade@example.test', 'Synthetic Gone', 'DEACTIVATED', 'PASSWORD_SET', 7, now())`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at, revoked_at, revocation_reason)
      SELECT gen_random_uuid(), '0193c000-0000-7000-8000-0000000000a1'::uuid, id, 'SELF'::scope_type, now(), now(), NULL::timestamptz, NULL::grant_revocation_reason
      FROM roles WHERE key = 'EMPLOYEE'
      UNION ALL
      SELECT gen_random_uuid(), '0193c000-0000-7000-8000-0000000000a3'::uuid, id, 'ORGANIZATION'::scope_type, now(), now(), now(), 'ACCOUNT_DEACTIVATED'::grant_revocation_reason
      FROM roles WHERE key = 'ADMIN'`;
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES ('0193c000-0000-7000-8000-000000000001', 'Amina', 'Upgrade', 'amina|upgrade', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`
      INSERT INTO person_protected_details (person_id, updated_at)
      VALUES ('0193c000-0000-7000-8000-000000000001', now())`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      VALUES (gen_random_uuid(), '0193c000-0000-7000-8000-000000000001', 'VOLUNTEER', DATE '2026-01-01', now())`;
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || email::text || display_name || status::text || credential_state::text
                               || version::text || updated_at::text, ',' ORDER BY id)) FROM users) AS users,
        (SELECT md5(string_agg(id::text || user_id::text || role_id::text || scope_type::text
                               || coalesce(revoked_at::text, '-') || coalesce(revocation_reason::text, '-'), ',' ORDER BY id))
           FROM user_role_grants) AS grants,
        (SELECT md5(string_agg(id::text || status::text || version::text || updated_at::text, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(id::text || version::text, ',' ORDER BY id)) FROM engagements) AS engagements,
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT LIKE 'documents.%'
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND rp.permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'documents.%' AND key NOT LIKE 'schedules.%' AND key <> 'organization.manage_safeguarding' AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(key::text || name::text || version::text, ',' ORDER BY id)) FROM roles) AS roles`;
    const before = await fingerprint();

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM users WHERE person_id IS NOT NULL`,
    ).toEqual([{ n: 0 }]);
    // The new value is usable once its own migration has committed.
    await prisma.$executeRaw`
      UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'ACCOUNT_UNLINKED'
      WHERE user_id = '0193c000-0000-7000-8000-0000000000a1'`;
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
    const drift = await run(
      'pnpm',
      [
        'exec',
        'prisma',
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      ],
      { env, cwd: process.cwd() },
    );
    expect(drift.stdout).toMatch(/No difference detected/);
  });
});
