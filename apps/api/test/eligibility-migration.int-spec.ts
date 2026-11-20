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
/** The last migration of Batch 3.3 (merged in PR #30). */
const LAST_3_3 = '20261121120000_overlap_authorizations';

const ID = {
  type: '0193c000-0000-7000-8000-0000000009a1',
  program: '0193c000-0000-7000-8000-0000000009b1',
  req1: '0193c000-0000-7000-8000-0000000009c1',
  req2: '0193c000-0000-7000-8000-0000000009c2',
  user: '0193c000-0000-7000-8000-0000000009d1',
};

async function populate(db: PrismaClient): Promise<void> {
  await db.$executeRaw`INSERT INTO qualification_types (id, name) VALUES (${ID.type}::uuid, 'Synthetic check')`;
  await db.$executeRaw`INSERT INTO programs (id, name, updated_at) VALUES (${ID.program}::uuid, 'Synthetic School', now())`;
  await db.$executeRaw`
    INSERT INTO eligibility_requirements (id, qualification_type_id, program_id, start_date, updated_at) VALUES
      (${ID.req1}::uuid, ${ID.type}::uuid, ${ID.program}::uuid, DATE '2026-01-01', now()),
      (${ID.req2}::uuid, ${ID.type}::uuid, NULL, DATE '2026-01-01', now())`;
  await db.$executeRaw`
    INSERT INTO users (id, email, display_name, status, credential_state, version, updated_at)
    VALUES (${ID.user}::uuid, 'eligibility.migration@example.test', 'Synthetic', 'ACTIVE', 'PASSWORD_SET', 1, now())`;
}

/**
 * Batch 3.4A migration (`20261122120000_eligibility_enforcement`; R11.5, R11.6): fresh install
 * (enum, NOT NULL column without default, guard trigger, one-way singleton setting, publication
 * columns, `organization.manage_safeguarding` for OWNER only and non-delegable); a repeat
 * deploy; and an upgrade of a populated Batch 3.3 database where **every existing requirement
 * becomes UNCLASSIFIED and nothing else changes** (fingerprint). Disposable databases only.
 */
describe('eligibility enforcement migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('eligfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: classification column and guard, one-way setting, publication columns, Owner-only permission', async () => {
    expect(
      await db.$queryRaw`SELECT enum_range(NULL::requirement_enforcement)::text AS e,
                                enum_range(NULL::eligibility_enforcement_state)::text AS s`,
    ).toEqual([{ e: '{UNCLASSIFIED,BLOCKING,ADVISORY}', s: '{NOT_ACTIVE,ACTIVE}' }]);
    expect(
      await db.$queryRaw`SELECT is_nullable, column_default FROM information_schema.columns
                         WHERE table_name = 'eligibility_requirements' AND column_name = 'enforcement'`,
    ).toEqual([{ is_nullable: 'NO', column_default: null }]);
    expect(
      await db.$queryRaw`SELECT count(*)::int AS n, bool_and(eligibility_enforcement_active_at IS NULL) AS off
                         FROM scheduling_settings`,
    ).toEqual([{ n: 1, off: true }]);
    expect(
      await db.$queryRaw`SELECT column_default FROM information_schema.columns
                         WHERE table_name = 'schedule_publications' AND column_name = 'eligibility_enforcement'`,
    ).toEqual([{ column_default: "'NOT_ACTIVE'::eligibility_enforcement_state" }]);
    expect(
      await db.$queryRaw`SELECT key, status::text AS status, delegable, sensitivity::text AS sensitivity,
                                allowed_scopes::text AS scopes
                         FROM permissions WHERE key = 'organization.manage_safeguarding'`,
    ).toEqual([
      {
        key: 'organization.manage_safeguarding',
        status: 'ACTIVE',
        delegable: false,
        sensitivity: 'RESTRICTED',
        scopes: '{ORGANIZATION}',
      },
    ]);
    expect(
      await db.$queryRaw`SELECT r.key AS role FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
                         WHERE rp.permission_key = 'organization.manage_safeguarding'`,
    ).toEqual([{ role: 'OWNER' }]);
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

  describe('database invariants (direct SQL)', () => {
    it('refuses UNCLASSIFIED on a new row or as a change target; a classified row cannot go back', async () => {
      await populateFresh();
      await expect(
        db.$executeRaw`INSERT INTO eligibility_requirements (id, qualification_type_id, start_date,
          enforcement, updated_at) VALUES (gen_random_uuid(), ${ID.type}::uuid, DATE '2026-01-01',
          'UNCLASSIFIED', now())`,
      ).rejects.toThrow(/UNCLASSIFIED is set only/);
      await expect(
        db.$executeRaw`INSERT INTO eligibility_requirements (id, qualification_type_id, start_date,
          updated_at) VALUES (gen_random_uuid(), ${ID.type}::uuid, DATE '2026-01-01', now())`,
      ).rejects.toThrow(/null value|not-null/i);
      await db.$executeRaw`UPDATE eligibility_requirements SET enforcement = 'ADVISORY' WHERE id = ${ID.req1}::uuid`;
      await expect(
        db.$executeRaw`UPDATE eligibility_requirements SET enforcement = 'UNCLASSIFIED' WHERE id = ${ID.req1}::uuid`,
      ).rejects.toThrow(/UNCLASSIFIED is set only/);
    });

    it('the activation is complete, one-way, single-row and never deleted', async () => {
      await expect(
        db.$executeRaw`UPDATE scheduling_settings SET eligibility_enforcement_active_at = now(), version = version + 1`,
      ).rejects.toThrow(/scheduling_settings_activation_check/);
      // Every activation field is required together (here: no actor).
      await expect(
        db.$executeRaw`UPDATE scheduling_settings SET eligibility_enforcement_active_at = now(),
          eligibility_activation_reason = 'Synthetic',
          eligibility_activation_counts = '{}'::jsonb, version = version + 1`,
      ).rejects.toThrow(/scheduling_settings_activation_check/);
      await expect(
        db.$executeRaw`INSERT INTO scheduling_settings (id) VALUES (true)`,
      ).rejects.toThrow(/duplicate key|scheduling_settings_pkey/);
      await expect(
        db.$executeRaw`INSERT INTO scheduling_settings (id) VALUES (false)`,
      ).rejects.toThrow(/singleton/);
      await db.$executeRaw`UPDATE scheduling_settings SET eligibility_enforcement_active_at = now(),
        eligibility_activated_by_id = ${ID.user}::uuid, eligibility_activation_reason = 'Synthetic',
        eligibility_activation_counts = '{"blockedPublishedDuties":0,"blockedWorkingDuties":0}'::jsonb,
        version = version + 1`;
      await expect(
        db.$executeRaw`UPDATE scheduling_settings SET eligibility_activation_reason = 'Changed', version = version + 1`,
      ).rejects.toThrow(/one-way/);
      await expect(
        db.$executeRaw`UPDATE scheduling_settings SET eligibility_enforcement_active_at = NULL,
          eligibility_activated_by_id = NULL, eligibility_activation_reason = NULL,
          eligibility_activation_counts = NULL, version = version + 1`,
      ).rejects.toThrow(/one-way/);
      await expect(db.$executeRaw`DELETE FROM scheduling_settings`).rejects.toThrow(
        /never deleted/,
      );
      await expect(db.$executeRawUnsafe('TRUNCATE scheduling_settings')).rejects.toThrow(
        /never deleted/,
      );
    });
  });

  let populated = false;
  async function populateFresh() {
    if (populated) return;
    populated = true;
    await db.$executeRaw`INSERT INTO qualification_types (id, name) VALUES (${ID.type}::uuid, 'Synthetic check')`;
    await db.$executeRaw`INSERT INTO programs (id, name, updated_at) VALUES (${ID.program}::uuid, 'Synthetic School', now())`;
    await db.$executeRaw`
      INSERT INTO eligibility_requirements (id, qualification_type_id, program_id, start_date, enforcement, updated_at)
      VALUES (${ID.req1}::uuid, ${ID.type}::uuid, ${ID.program}::uuid, DATE '2026-01-01', 'BLOCKING', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, version, updated_at)
      VALUES (${ID.user}::uuid, 'eligibility.fresh@example.test', 'Synthetic', 'ACTIVE', 'PASSWORD_SET', 1, now())`;
  }

  it('upgrades a populated Batch 3.3 database: every requirement UNCLASSIFIED, nothing else changed', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_eligupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_3_3, env));
    const prisma = client(target.toString());
    await populate(prisma);
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || qualification_type_id || coalesce(program_id::text, '-') || start_date || coalesce(end_date::text, '-') || version, ',' ORDER BY id)) FROM eligibility_requirements) AS requirements,
        (SELECT md5(string_agg(id::text || name::text || status::text || version, ',' ORDER BY id)) FROM qualification_types) AS types,
        (SELECT md5(string_agg(key || status::text, ',' ORDER BY key)) FROM permissions WHERE key NOT IN ('organization.manage_safeguarding', 'schedules.read_coverage_terms') AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(role_id::text || permission_key, ',' ORDER BY 1)) FROM role_permissions WHERE permission_key NOT IN ('organization.manage_safeguarding', 'schedules.read_coverage_terms') AND permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT count(*)::text FROM schedule_publications) AS publications`;
    const before = await fingerprint();
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT id, enforcement::text AS e FROM eligibility_requirements ORDER BY id`,
    ).toEqual([
      { id: ID.req1, e: 'UNCLASSIFIED' },
      { id: ID.req2, e: 'UNCLASSIFIED' },
    ]);
    expect(
      await prisma.$queryRaw`SELECT eligibility_enforcement_active_at FROM scheduling_settings`,
    ).toEqual([{ eligibility_enforcement_active_at: null }]);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 180_000);
});
