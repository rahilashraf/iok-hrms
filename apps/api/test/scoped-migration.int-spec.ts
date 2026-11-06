import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';

const run = promisify(execFile);
/** The last migration released with Batch 2.7. */
const LAST_BATCH_2_7 = '20261109140000_supervision_primary_overlap_guard';
const SCOPED = '20261110120000_scoped_authorization';

/**
 * Batch 2.8 migration (`20261110120000_scoped_authorization`): it refuses to apply while
 * unrevoked unit-scope grants exist (they were inert and must never silently become access),
 * applies once they are revoked, and changes no existing grant, role, permission or user.
 */
describe('scoped authorization migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  async function scratch(label: string) {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_${label}_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_7, env));
    return { env, prisma: client(target.toString()) };
  }

  async function seed(prisma: PrismaClient) {
    const user = '0193c000-0000-7000-8000-0000000000a1';
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, 'scoped-migration@example.test', 'Synthetic', 'ACTIVE', 'PASSWORD_SET', now())`;
    const admin = await prisma.$queryRaw<
      { id: string }[]
    >`SELECT id FROM roles WHERE key = 'ADMIN'`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
      VALUES (gen_random_uuid(), ${user}::uuid, ${admin[0]!.id}::uuid, 'ORGANIZATION', now(), now())`;
    return { user, adminRole: admin[0]!.id };
  }

  const fingerprint = (prisma: PrismaClient) => prisma.$queryRaw<Record<string, string>[]>`
    SELECT
      (SELECT md5(string_agg(id::text || user_id || role_id || scope_type || coalesce(scope_id::text, '-')
         || coalesce(revoked_at::text, '-'), ',' ORDER BY id)) FROM user_role_grants) AS grants,
      (SELECT md5(string_agg(key || status::text || allowed_scopes::text, ',' ORDER BY key)) FROM permissions) AS permissions,
      (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
         FROM role_permissions rp JOIN roles r ON r.id = rp.role_id) AS role_permissions,
      (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM users) AS users`;

  it('refuses to apply while an unrevoked unit-scope grant exists, then applies once it is revoked', async () => {
    const { env, prisma } = await scratch('scopedpre');
    const { user, adminRole } = await seed(prisma);
    // A stray, inert PROGRAM grant from before Batch 2.8 (possible: no trigger yet).
    const program = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO programs (id, name, updated_at) VALUES (gen_random_uuid(), 'Stray Program', now()) RETURNING id`;
    const stray = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from, granted_at)
      VALUES (gen_random_uuid(), ${user}::uuid, ${adminRole}::uuid, 'PROGRAM', ${program[0]!.id}::uuid, now(), now())
      RETURNING id`;
    const before = await fingerprint(prisma);
    await expect(
      run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() }),
    ).rejects.toThrow(/unrevoked PROGRAM, ASSIGNED_PEOPLE or DEPARTMENT grants exist/);
    expect(await fingerprint(prisma)).toEqual(before);
    // Revoke explicitly, mark the failed attempt rolled back, deploy again.
    await prisma.$executeRaw`
      UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE id = ${stray[0]!.id}::uuid`;
    await run('pnpm', ['exec', 'prisma', 'migrate', 'resolve', '--rolled-back', SCOPED], {
      env,
      cwd: process.cwd(),
    });
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    // The revoked row stays revoked and cannot be revived.
    await expect(
      prisma.$executeRaw`UPDATE user_role_grants SET revoked_at = NULL, revocation_reason = NULL WHERE id = ${stray[0]!.id}::uuid`,
    ).rejects.toThrow(/cannot be reinstated/);
  });

  it('upgrades a populated Batch 2.7 database without changing any grant, role, permission or user', async () => {
    const { env, prisma } = await scratch('scopedup');
    await seed(prisma);
    const before = await fingerprint(prisma);
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint(prisma)).toEqual(before);
    const triggers = await prisma.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'user_role_grants_scope_ref'`;
    expect(triggers).toEqual([{ t: 'user_role_grants_scope_ref' }]);
    const index = await prisma.$queryRaw<{ i: string }[]>`
      SELECT indexname AS i FROM pg_indexes WHERE indexname = 'user_role_grants_scope_active_idx'`;
    expect(index).toEqual([{ i: 'user_role_grants_scope_active_idx' }]);
    // DEPARTMENT is refused on every path from now on.
    const user = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM users LIMIT 1`;
    const role = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM roles WHERE key = 'ADMIN'`;
    await expect(
      prisma.$executeRaw`
        INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from, granted_at)
        VALUES (gen_random_uuid(), ${user[0]!.id}::uuid, ${role[0]!.id}::uuid, 'DEPARTMENT', gen_random_uuid(), now(), now())`,
    ).rejects.toThrow(/DEPARTMENT scope cannot be granted/);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });
});
