import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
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
const LAST_BATCH_2_2 = '20261105130000_idempotency_keys';
/** The last migration released with Batch 2.3. */
const LAST_BATCH_2_3 = '20261106130000_employee_self_protected_details';
const PEOPLE_TABLES = [
  'person_contact_points',
  'person_duplicate_reviews',
  'person_emergency_contacts',
  'person_protected_details',
  'persons',
  'workforce_revisions',
];

/**
 * Batch 2.3 migration (`20261106120000_person_core`): fresh install, repeat deploy, upgrade of
 * a populated Batch 2.2 database, and the database-level rules (constraints, foreign keys,
 * guard and append-only triggers, the shared age function). Disposable `…_test` databases only.
 */
describe('person core migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  beforeAll(async () => {
    fresh = await createScratchDatabase('peoplefresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  async function workforceCatalogue(prisma: PrismaClient) {
    const permissions = await prisma.$queryRaw<
      { key: string; status: string; allowed_scopes: string[]; delegable: boolean }[]
    >`SELECT key, status::text, allowed_scopes::text[], delegable FROM permissions
      WHERE key LIKE 'workforce.%' ORDER BY key`;
    const memberships = await prisma.$queryRaw<{ m: string }[]>`
      SELECT coalesce(r.key, 'CUSTOM') || ':' || rp.permission_key AS m
      FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.permission_key LIKE 'workforce.%' ORDER BY 1`;
    return { permissions, memberships: memberships.map((r) => r.m) };
  }

  it('installs fresh, is idempotent, and has the approved catalogue', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE tablename = ANY(${PEOPLE_TABLES}) ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(PEOPLE_TABLES);
    const before = await db.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM _prisma_migrations`;
    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: fresh.env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations|successfully applied/);
    expect(await db.$queryRaw`SELECT count(*) AS n FROM _prisma_migrations`).toEqual(before);

    expect(await workforceCatalogue(db)).toEqual({
      permissions: [
        {
          key: 'workforce.manage',
          status: 'ACTIVE',
          allowed_scopes: ['ORGANIZATION'],
          delegable: true,
        },
        {
          key: 'workforce.read',
          status: 'ACTIVE',
          allowed_scopes: ['ORGANIZATION', 'DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
          delegable: true,
        },
        {
          key: 'workforce.read_minors',
          status: 'ACTIVE',
          allowed_scopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE'],
          delegable: true,
        },
        {
          key: 'workforce.read_protected',
          status: 'ACTIVE',
          allowed_scopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
          delegable: true,
        },
      ],
      memberships: [
        'ADMIN:workforce.manage',
        'ADMIN:workforce.read',
        'EMPLOYEE:workforce.read',
        'EMPLOYEE:workforce.read_protected',
        'OWNER:workforce.manage',
        'OWNER:workforce.read',
        'OWNER:workforce.read_minors',
        'OWNER:workforce.read_protected',
        'PAYROLL_STAFF:workforce.read',
      ],
    });
    // Nothing is seeded and no excluded column exists (decision P9).
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM persons`).toEqual([{ n: 0 }]);
    const excluded = await db.$queryRaw<{ c: string }[]>`
      SELECT column_name AS c FROM information_schema.columns
      WHERE table_name = ANY(${PEOPLE_TABLES})
        AND column_name ~ '(sin|social|address|bank|medical|health|photo)'`;
    expect(excluded).toEqual([]);
  });

  it('upgrades a populated Batch 2.2 database, changing only the approved catalogue rows', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_peopleupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_2, env));
    const prisma = client(target.toString());
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'persons'`,
    ).toEqual([{ n: 0 }]);

    // Synthetic Phase 1 and Batch 2.1 data, including a custom role with workforce keys.
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at) VALUES
        ('0193b000-0000-7000-8000-000000000001', 'owner@example.test', 'Synthetic Owner', 'ACTIVE', 'PASSWORD_SET', now())`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
      SELECT gen_random_uuid(), '0193b000-0000-7000-8000-000000000001', id, 'ORGANIZATION', now(), now()
      FROM roles WHERE key = 'OWNER'`;
    await prisma.$executeRaw`
      INSERT INTO roles (id, name, kind, grantable_scopes, updated_at)
      VALUES ('0193b000-0000-7000-8000-0000000000aa', 'Synthetic Directory Reader', 'CUSTOM', ARRAY['ORGANIZATION']::scope_type[], now())`;
    await prisma.$executeRaw`
      INSERT INTO role_permissions (role_id, permission_key)
      VALUES ('0193b000-0000-7000-8000-0000000000aa', 'workforce.read')`;
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at) VALUES (gen_random_uuid(), 'Synthetic Program', now())`;
    await prisma.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source)
      VALUES (gen_random_uuid(), 'SYSTEM', 'synthetic-fixture', 'identity.owner.bootstrapped', 'SUCCESS', 'SEED')`;

    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || email::text || status::text || version::text, ',' ORDER BY id)) FROM users) AS users,
        (SELECT md5(string_agg(user_id::text || role_id::text || scope_type::text || coalesce(revoked_at::text, ''), ',' ORDER BY id)) FROM user_role_grants) AS grants,
        (SELECT md5(string_agg(id::text || action, ',' ORDER BY id)) FROM audit_events) AS audit,
        (SELECT md5(string_agg(id::text || name::text || status::text || version::text, ',' ORDER BY id)) FROM programs) AS programs,
        (SELECT md5(string_agg(legal_name::text || display_name, ',')) FROM organizations) AS organization,
        (SELECT md5(string_agg(coalesce(r.key, r.name::text) || ':' || rp.permission_key, ',' ORDER BY 1))
           FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
           WHERE NOT (r.key IN ('OWNER', 'EMPLOYEE') AND rp.permission_key LIKE 'workforce.read_%')
             AND rp.permission_key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms')) AS role_permissions,
        (SELECT md5(string_agg(key || status::text || delegable::text || allowed_scopes::text, ',' ORDER BY key))
           FROM permissions WHERE key NOT LIKE 'workforce.%' AND key NOT IN ('schedules.publish', 'schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms')) AS other_permissions,
        (SELECT md5(string_agg(coalesce(key, '') || name::text || is_active::text || version::text, ',' ORDER BY id)) FROM roles) AS roles`;
    const before = await fingerprint();
    const catalogueBefore = await workforceCatalogue(prisma);
    expect(catalogueBefore.permissions.map((p) => `${p.key}:${p.status}`)).toEqual([
      'workforce.manage:RESERVED',
      'workforce.read:RESERVED',
    ]);

    // Upgrade with the Batch 2.3 migrations (Batch 2.4's own catalogue change is pinned by
    // work-migration.int-spec.ts); the full folder is applied on top afterwards.
    cleanups.push(await deployMigrationsThrough(LAST_BATCH_2_3, env));

    expect(await fingerprint()).toEqual(before);
    const after = await workforceCatalogue(prisma);
    expect(
      after.permissions.map((p) => `${p.key}:${p.status}:${p.allowed_scopes.join('|')}`),
    ).toEqual([
      'workforce.manage:ACTIVE:ORGANIZATION',
      'workforce.read:ACTIVE:ORGANIZATION|DEPARTMENT|PROGRAM|ASSIGNED_PEOPLE|SELF',
      'workforce.read_minors:ACTIVE:ORGANIZATION|PROGRAM|ASSIGNED_PEOPLE',
      'workforce.read_protected:ACTIVE:ORGANIZATION|PROGRAM|ASSIGNED_PEOPLE|SELF',
    ]);
    // Exactly three memberships were added: OWNER (2) and EMPLOYEE (1, decision P12b). The
    // custom role kept its own permission and gained nothing.
    expect(after.memberships.filter((m) => !catalogueBefore.memberships.includes(m))).toEqual([
      'EMPLOYEE:workforce.read_protected',
      'OWNER:workforce.read_minors',
      'OWNER:workforce.read_protected',
    ]);
    expect(after.memberships.filter((m) => m.startsWith('CUSTOM:'))).toEqual([
      'CUSTOM:workforce.read',
    ]);
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });

  describe('database rules', () => {
    async function person(overrides: Record<string, unknown> = {}): Promise<string> {
      const id = randomUUID();
      const p = { given: 'Amina', category: 'KNOWN_ADULT', ...overrides };
      await db.$executeRaw`
        INSERT INTO persons (id, legal_given_names, name_key, age_category, updated_at)
        VALUES (${id}::uuid, ${p.given}, 'amina|', ${p.category}::age_category, now())`;
      await db.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${id}::uuid, now())`;
      return id;
    }

    it('requires an age category and valid names (no default, P39)', async () => {
      await expect(
        db.$executeRaw`INSERT INTO persons (id, legal_given_names, name_key, updated_at)
                       VALUES (gen_random_uuid(), 'Amina', 'amina|', now())`,
      ).rejects.toThrow();
      await expect(person({ given: '  ' })).rejects.toThrow(/persons_name_check/);
      await expect(person({ given: ' Padded' })).rejects.toThrow(/persons_name_check/);
    });

    it('enforces foreign keys and forbids deleting people or their details', async () => {
      await expect(
        db.$executeRaw`INSERT INTO person_contact_points (id, person_id, kind, purpose, value, updated_at)
                       VALUES (gen_random_uuid(), gen_random_uuid(), 'EMAIL', 'WORK', 'a@example.test', now())`,
      ).rejects.toThrow(/foreign key/);
      const id = await person();
      for (const table of ['persons', 'person_protected_details']) {
        const column = table === 'persons' ? 'id' : 'person_id';
        await expect(
          db.$executeRawUnsafe(`DELETE FROM ${table} WHERE ${column} = '${id}'`),
        ).rejects.toThrow(/never deleted/);
      }
    });

    it('checks contact formats, archive state and one active primary', async () => {
      const id = await person();
      const insert = (kind: string, value: string, primary = false) =>
        db.$executeRaw`INSERT INTO person_contact_points (id, person_id, kind, purpose, value, is_primary, updated_at)
                       VALUES (gen_random_uuid(), ${id}::uuid, ${kind}::contact_kind, 'WORK', ${value}, ${primary}, now())`;
      await expect(insert('EMAIL', 'Upper@Example.test')).rejects.toThrow(/value_check/);
      await expect(insert('PHONE', '519-555-0101')).rejects.toThrow(/value_check/);
      await insert('EMAIL', 'one@example.test', true);
      await expect(insert('EMAIL', 'two@example.test', true)).rejects.toThrow(/primary_key/);
      await expect(
        db.$executeRaw`INSERT INTO person_emergency_contacts (id, person_id, name, phone, priority, updated_at)
                       VALUES (gen_random_uuid(), ${id}::uuid, 'X', '+15195550100', 0, now())`,
      ).rejects.toThrow(/person_emergency_contacts_check/);
      await db.$executeRaw`INSERT INTO person_emergency_contacts (id, person_id, name, phone, priority, updated_at)
                           VALUES (gen_random_uuid(), ${id}::uuid, 'X', '+15195550100', 1, now())`;
      for (const table of ['person_contact_points', 'person_emergency_contacts']) {
        await expect(
          db.$executeRawUnsafe(`DELETE FROM ${table} WHERE person_id = '${id}'`),
        ).rejects.toThrow(/never deleted/);
      }
    });

    it('pairs age verification fields and refuses a future date of birth', async () => {
      const id = await person();
      await expect(
        db.$executeRaw`UPDATE person_protected_details SET age_verification_status = 'VERIFIED' WHERE person_id = ${id}::uuid`,
      ).rejects.toThrow(/verification_check/);
      await expect(
        db.$executeRaw`UPDATE person_protected_details SET date_of_birth = (now() + interval '3 days')::date WHERE person_id = ${id}::uuid`,
      ).rejects.toThrow(/future/);
      await expect(
        db.$executeRaw`UPDATE person_protected_details SET date_of_birth = '1899-12-31' WHERE person_id = ${id}::uuid`,
      ).rejects.toThrow(/dob_check/);
    });

    it('refuses age-category changes without the reclassification flag', async () => {
      const id = await person();
      await expect(
        db.$executeRaw`UPDATE persons SET age_category = 'UNKNOWN' WHERE id = ${id}::uuid`,
      ).rejects.toThrow(/age reclassification/);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('iok.allow_age_reclassification', 'on', true)`;
        await tx.$executeRaw`UPDATE persons SET age_category = 'UNKNOWN' WHERE id = ${id}::uuid`;
      });
      // The flag is transaction-local: the next statement is guarded again.
      await expect(
        db.$executeRaw`UPDATE persons SET age_category = 'KNOWN_ADULT' WHERE id = ${id}::uuid`,
      ).rejects.toThrow(/age reclassification/);
    });

    it('keeps revisions and duplicate reviews append-only with valid rows', async () => {
      const id = await person();
      await expect(
        db.$executeRaw`INSERT INTO person_duplicate_reviews (id, person_id, candidate_person_id, matched_rules, decision, decided_by_id, decided_at, reason)
                       VALUES (gen_random_uuid(), ${id}::uuid, gen_random_uuid(), ARRAY['date_of_birth'], 'CONFIRMED_DISTINCT', gen_random_uuid(), now(), 'x')`,
      ).rejects.toThrow(/person_duplicate_reviews_check/);
      await expect(
        db.$executeRaw`INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, revision, change_kind, snapshot, subject_age_protected)
                       VALUES (gen_random_uuid(), 'document', ${id}::uuid, ${id}::uuid, 1, 'created', '{}', false)`,
      ).rejects.toThrow(/workforce_revisions_check/);
      const revision = randomUUID();
      await db.$executeRaw`INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, revision, change_kind, snapshot, subject_age_protected)
                           VALUES (${revision}::uuid, 'person', ${id}::uuid, ${id}::uuid, 1, 'created', '{}', false)`;
      await expect(
        db.$executeRaw`UPDATE workforce_revisions SET snapshot = '{"x":1}' WHERE id = ${revision}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        db.$executeRaw`INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, revision, change_kind, snapshot, subject_age_protected)
                       VALUES (gen_random_uuid(), 'person', ${id}::uuid, ${id}::uuid, 1, 'updated', '{}', false)`,
      ).rejects.toThrow(/entity_revision_key/);
    });

    it('evaluates the shared age predicate in SQL (boundaries, conflicts, null inputs)', async () => {
      const cases: [string | null, string | null, string | null, boolean][] = [
        ['KNOWN_ADULT', null, '2026-11-06', false],
        ['UNKNOWN', null, '2026-11-06', true],
        ['KNOWN_MINOR', '1990-01-01', '2026-11-06', true],
        ['KNOWN_ADULT', '2008-11-06', '2026-11-05', true],
        ['KNOWN_ADULT', '2008-11-06', '2026-11-06', false],
        ['KNOWN_ADULT', '2008-02-29', '2026-02-28', true],
        ['KNOWN_ADULT', '2008-02-29', '2026-03-01', false],
        [null, null, '2026-11-06', true],
        ['KNOWN_ADULT', null, null, true],
      ];
      for (const [category, dob, today, expected] of cases) {
        const [row] = await db.$queryRaw<{ p: boolean }[]>`
          SELECT person_age_protected(${category}::age_category, ${dob}::date, ${today}::date) AS p`;
        expect(row?.p, `${category} ${dob} ${today}`).toBe(expected);
      }
    });
  });
});
