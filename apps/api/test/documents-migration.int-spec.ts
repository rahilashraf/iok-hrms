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
/** The last migration released before Batch 2.10 (Batch 2.9 added none). */
const LAST_BATCH_2_9 = '20261112120000_assignment_transfer_revision_guard';

/**
 * Batch 2.10 migration (`20261113120000_documents_qualifications`): fresh install with every
 * table and guard, a repeat deploy, and an upgrade of a populated Batch 2.9 database in which
 * the ONLY changes are the four new `documents.*` permissions and their built-in role grants
 * (P12c, EMPLOYEE SELF read). Nothing is seeded (P26). Disposable `…_test` databases only.
 */
describe('documents and qualifications migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('docfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh with the tables and guards, seeds nothing, and grants exactly P12c', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename IN (
        'document_categories', 'qualification_types', 'eligibility_requirements',
        'document_storage_objects', 'workforce_documents', 'workforce_document_versions',
        'document_verifications', 'person_qualifications', 'person_qualification_revisions',
        'qualification_verifications', 'qualification_evidence') ORDER BY 1`;
    expect(tables).toHaveLength(11);
    for (const table of ['document_categories', 'qualification_types', 'workforce_documents']) {
      expect(await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([
        { n: 0 },
      ]);
    }
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal AND tgname IN (
        'workforce_document_versions_update_guard', 'document_verifications_append_only',
        'document_verifications_guard', 'qualification_verifications_guard',
        'qualification_evidence_guard', 'person_qualifications_revision_recorded',
        'workforce_documents_versions_counted', 'document_storage_objects_guard') ORDER BY 1`;
    expect(triggers).toHaveLength(8);
    const grants = await db.$queryRaw<{ role: string; key: string }[]>`
      SELECT r.key AS role, rp.permission_key AS key FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id WHERE rp.permission_key LIKE 'documents.%' ORDER BY 1, 2`;
    expect(grants).toEqual([
      { role: 'ADMIN', key: 'documents.manage' },
      { role: 'ADMIN', key: 'documents.read' },
      { role: 'EMPLOYEE', key: 'documents.read' },
      { role: 'OWNER', key: 'documents.manage' },
      { role: 'OWNER', key: 'documents.read' },
      { role: 'OWNER', key: 'documents.read_restricted' },
      { role: 'OWNER', key: 'documents.verify' },
    ]);
  });

  it('refuses TRUNCATE on every documents and qualifications table (Batch 2.13, review M1)', async () => {
    for (const table of [
      'document_categories',
      'qualification_types',
      'eligibility_requirements',
      'document_storage_objects',
      'workforce_documents',
      'workforce_document_versions',
      'document_verifications',
      'person_qualifications',
      'person_qualification_revisions',
      'qualification_verifications',
      'qualification_evidence',
    ]) {
      // A referenced table already refuses a plain TRUNCATE (foreign key); CASCADE would empty
      // it and everything referencing it, so the guard must refuse that too.
      await expect(db.$executeRawUnsafe(`TRUNCATE ${table}`), table).rejects.toThrow();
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

  it('upgrades a populated Batch 2.9 database, adding only the documents permissions', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_docupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_9, env));
    const prisma = client(target.toString());
    // Synthetic Batch 2.9 data: a Person and a custom role (which must not gain anything).
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES ('0193c000-0000-7000-8000-0000000000d1', 'Amina', 'Upgrade', 'amina|upgrade', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`
      INSERT INTO roles (id, name, kind, grantable_scopes, updated_at)
      VALUES ('0193c000-0000-7000-8000-0000000000e1', 'Synthetic Custom', 'CUSTOM', ARRAY['ORGANIZATION']::scope_type[], now())`;
    await prisma.$executeRaw`
      INSERT INTO role_permissions (role_id, permission_key)
      VALUES ('0193c000-0000-7000-8000-0000000000e1', 'workforce.read')`;
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || version::text, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE rp.permission_key NOT LIKE 'documents.%'
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND rp.permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'documents.%' AND key NOT LIKE 'schedules.%' AND key <> 'organization.manage_safeguarding' AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(key::text || name::text || version::text, ',' ORDER BY id)) FROM roles) AS roles`;
    const before = await fingerprint();
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM permissions WHERE key LIKE 'documents.%'`,
    ).toEqual([{ n: 0 }]);

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    expect(await fingerprint()).toEqual(before);
    const added = await prisma.$queryRaw<{ role: string; key: string }[]>`
      SELECT coalesce(r.key, r.name::text) AS role, rp.permission_key AS key FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id WHERE rp.permission_key LIKE 'documents.%' ORDER BY 1, 2`;
    expect(added.map((a) => `${a.role}:${a.key}`)).toEqual([
      'ADMIN:documents.manage',
      'ADMIN:documents.read',
      'EMPLOYEE:documents.read',
      'OWNER:documents.manage',
      'OWNER:documents.read',
      'OWNER:documents.read_restricted',
      'OWNER:documents.verify',
    ]);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });
});
