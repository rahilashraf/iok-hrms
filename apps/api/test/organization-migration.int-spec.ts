import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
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
const BATCH_2_1 = '20261105120000_organization_structure';
/** The last migration released with Batches 2.1 and 2.2. */
const LAST_BATCH_2_2 = '20261105130000_idempotency_keys';

/**
 * Batch 2.1 migration: fresh install, repeat deploy, and upgrade of a populated Phase 1
 * database. Every database here is a disposable, guarded `…_test` database.
 */
describe('organization structure migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  async function seedState(prisma: PrismaClient) {
    const [counts] = await prisma.$queryRaw<
      {
        organizations: bigint;
        employers: bigint;
        programs: bigint;
        positions: bigint;
        locations: bigint;
        links: bigint;
      }[]
    >`
      SELECT (SELECT count(*) FROM organizations) AS organizations,
             (SELECT count(*) FROM legal_employers) AS employers,
             (SELECT count(*) FROM programs) AS programs,
             (SELECT count(*) FROM positions) AS positions,
             (SELECT count(*) FROM work_locations) AS locations,
             (SELECT count(*) FROM program_work_locations) AS links`;
    const rolePermissions = await prisma.$queryRaw<{ key: string; permission_key: string }[]>`
      SELECT r.key, rp.permission_key FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.permission_key LIKE 'organization.%'
        -- Batch 3.4A adds organization.manage_safeguarding (OWNER); asserted by its own test.
        AND rp.permission_key <> 'organization.manage_safeguarding'
      ORDER BY r.key, rp.permission_key`;
    return {
      counts: Object.fromEntries(Object.entries(counts ?? {}).map(([k, v]) => [k, Number(v)])),
      organization: await prisma.organization.findFirst({
        select: {
          legalName: true,
          displayName: true,
          shortName: true,
          timezone: true,
          version: true,
        },
      }),
      employer: await prisma.legalEmployer.findFirst({
        select: { legalName: true, operatingName: true, status: true },
      }),
      rolePermissions: rolePermissions.map((r) => `${r.key}:${r.permission_key}`),
    };
  }

  const EXPECTED_SEED = {
    counts: { organizations: 1, employers: 1, programs: 0, positions: 0, locations: 0, links: 0 },
    organization: {
      legalName: 'Institute of Knowledge Foundation',
      displayName: 'Institute of Knowledge Foundation',
      shortName: 'IOK',
      timezone: 'America/Toronto',
      version: 1,
    },
    employer: {
      legalName: 'Institute of Knowledge Foundation',
      operatingName: null,
      status: 'ACTIVE',
    },
    rolePermissions: [
      'ADMIN:organization.manage',
      'ADMIN:organization.read',
      'OWNER:organization.manage',
      'OWNER:organization.manage_identity',
      'OWNER:organization.read',
    ],
  };

  it('seeds exactly the organization and legal employer on a fresh database, and is idempotent', async () => {
    const scratch: ScratchDatabase = await createScratchDatabase('orgfresh');
    cleanups.push(() => scratch.drop());
    const prisma = client(scratch.url);
    expect(await seedState(prisma)).toEqual(EXPECTED_SEED);

    // Deploying again applies nothing and duplicates nothing.
    const migrationsBefore = await prisma.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: scratch.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    const migrationsAfter = await prisma.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM _prisma_migrations`;
    expect(migrationsAfter).toEqual(migrationsBefore);
    expect(await seedState(prisma)).toEqual(EXPECTED_SEED);

    // No department objects exist (decision P35).
    const departments = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.tables WHERE table_name LIKE 'department%'`;
    expect(Number(departments[0]?.n)).toBe(0);
  });

  it('upgrades a populated Phase 1 database without changing its accounts, roles, sessions or audit', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_orgupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });

    // 1. Apply only the Phase 1 migrations (a temporary copy of the migrations folder).
    const dir = await mkdtemp(join(tmpdir(), 'iok-phase1-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const source = resolve('prisma/migrations');
    for (const entry of await readdir(source)) {
      if (entry === BATCH_2_1 || entry > BATCH_2_1) continue;
      await cp(join(source, entry), join(dir, 'migrations', entry), { recursive: true });
    }
    const config = join(dir, 'prisma.config.ts');
    await writeFile(
      config,
      `export default { schema: ${JSON.stringify(resolve('prisma/schema.prisma'))}, ` +
        `migrations: { path: ${JSON.stringify(join(dir, 'migrations'))} }, ` +
        `datasource: { url: process.env.DATABASE_URL } };\n`,
    );
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy', '--config', config], {
      env,
      cwd: process.cwd(),
    });

    const prisma = client(target.toString());
    expect(
      (
        await prisma.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM pg_tables WHERE tablename = 'programs'`
      )[0]?.n,
    ).toBe(0n);

    // 2. Phase 1 data (synthetic): an Owner with a session, an Employee, and audit history.
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at) VALUES
        ('0193a000-0000-7000-8000-000000000001', 'owner@example.test', 'Synthetic Owner', 'ACTIVE', 'PASSWORD_SET', now()),
        ('0193a000-0000-7000-8000-000000000002', 'employee@example.test', 'Synthetic Employee', 'ACTIVE', 'PASSWORD_SET', now())`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
      SELECT gen_random_uuid(), '0193a000-0000-7000-8000-000000000001', id, 'ORGANIZATION', now(), now()
      FROM roles WHERE key = 'OWNER'`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
      SELECT gen_random_uuid(), '0193a000-0000-7000-8000-000000000002', id, 'SELF', now(), now()
      FROM roles WHERE key = 'EMPLOYEE'`;
    await prisma.$executeRaw`
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
      VALUES (gen_random_uuid(), '0193a000-0000-7000-8000-000000000001', sha256('synthetic'::bytea),
              now(), now(), now() + interval '30 minutes', now() + interval '12 hours')`;
    await prisma.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source)
      VALUES (gen_random_uuid(), 'SYSTEM', 'synthetic-fixture', 'identity.owner.bootstrapped', 'SUCCESS', 'SEED')`;

    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || email::text || status::text || version::text, ',' ORDER BY id)) FROM users) AS users,
        (SELECT md5(string_agg(user_id::text || role_id::text || scope_type::text || coalesce(revoked_at::text, ''), ',' ORDER BY id)) FROM user_role_grants) AS grants,
        (SELECT md5(string_agg(id::text || coalesce(revoked_at::text, ''), ',' ORDER BY id)) FROM sessions) AS sessions,
        (SELECT md5(string_agg(id::text || action, ',' ORDER BY id)) FROM audit_events) AS audit,
        (SELECT md5(string_agg(r.key || ':' || rp.permission_key, ',' ORDER BY r.key, rp.permission_key))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT LIKE 'organization.%'
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms')) AS phase1_role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'organization.%' AND key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms')) AS phase1_permissions,
        (SELECT md5(string_agg(key || name::text || is_active::text || version::text, ',' ORDER BY key)) FROM roles) AS roles`;
    const before = await fingerprint();

    // 3. Upgrade with the Batch 2.1 and 2.2 migrations (Batch 2.3's intended workforce
    // catalogue changes are pinned by people-migration.int-spec.ts).
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_2, env));

    expect(await fingerprint()).toEqual(before);
    expect(await seedState(prisma)).toEqual(EXPECTED_SEED);

    // 4. The full, current migrations folder then applies cleanly on top.
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await seedState(prisma)).toEqual(EXPECTED_SEED);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });
});
