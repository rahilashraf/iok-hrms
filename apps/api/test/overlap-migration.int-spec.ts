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
/** The last migration of Batch 3.2 (merged in PR #29). */
const LAST_3_2 = '20261120130000_schedule_publication';
const TABLES = ['overlap_authorization_occurrences', 'overlap_authorizations'];

const ID = {
  person: '0193c000-0000-7000-8000-0000000007a1',
  other: '0193c000-0000-7000-8000-0000000007a2',
  school: '0193c000-0000-7000-8000-0000000007b1',
  hifdh: '0193c000-0000-7000-8000-0000000007b2',
  position: '0193c000-0000-7000-8000-0000000007c1',
  engagement: '0193c000-0000-7000-8000-0000000007d1',
  otherEngagement: '0193c000-0000-7000-8000-0000000007d2',
  a: '0193c000-0000-7000-8000-0000000007e1',
  b: '0193c000-0000-7000-8000-0000000007e2',
  otherA: '0193c000-0000-7000-8000-0000000007e3',
  dutyA: '0193c000-0000-7000-8000-0000000007f1',
  dutyB: '0193c000-0000-7000-8000-0000000007f2',
  dutyOther: '0193c000-0000-7000-8000-0000000007f3',
  approver: '0193c000-0000-7000-8000-0000000008a1',
  selfUser: '0193c000-0000-7000-8000-0000000008a2',
};

/** Synthetic rows: one Person with School and Hifdh assignments and an overlapping pair. */
async function populate(db: PrismaClient): Promise<void> {
  for (const [id, family] of [
    [ID.person, 'Overlap'],
    [ID.other, 'Other'],
  ] as const) {
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${id}::uuid, 'Synthetic', ${family}, ${`synthetic|${family.toLowerCase()}`}, 'KNOWN_ADULT', now())`;
    await db.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${id}::uuid, now())`;
  }
  await db.$executeRaw`INSERT INTO programs (id, name, updated_at) VALUES
    (${ID.school}::uuid, 'Synthetic School', now()), (${ID.hifdh}::uuid, 'Synthetic Hifdh', now())`;
  await db.$executeRaw`INSERT INTO positions (id, title, updated_at) VALUES (${ID.position}::uuid, 'Synthetic Teacher', now())`;
  await db.$executeRaw`
    INSERT INTO engagements (id, person_id, kind, start_date, updated_at) VALUES
      (${ID.engagement}::uuid, ${ID.person}::uuid, 'VOLUNTEER', DATE '2026-01-01', now()),
      (${ID.otherEngagement}::uuid, ${ID.other}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;
  await db.$executeRaw`
    INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at) VALUES
      (${ID.a}::uuid, ${ID.engagement}::uuid, ${ID.person}::uuid, ${ID.position}::uuid, ${ID.school}::uuid, DATE '2026-01-01', now()),
      (${ID.b}::uuid, ${ID.engagement}::uuid, ${ID.person}::uuid, ${ID.position}::uuid, ${ID.hifdh}::uuid, DATE '2026-01-01', now()),
      (${ID.otherA}::uuid, ${ID.otherEngagement}::uuid, ${ID.other}::uuid, ${ID.position}::uuid, ${ID.school}::uuid, DATE '2026-01-01', now())`;
  await db.$transaction(async (tx) => {
    for (const [id, assignment, person, program, from, to] of [
      [ID.dutyA, ID.a, ID.person, ID.school, '2027-06-01 13:00Z', '2027-06-01 16:00Z'],
      [ID.dutyB, ID.b, ID.person, ID.hifdh, '2027-06-01 15:00Z', '2027-06-01 17:00Z'],
      [ID.dutyOther, ID.otherA, ID.other, ID.school, '2027-06-01 15:00Z', '2027-06-01 17:00Z'],
    ] as const) {
      await tx.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        VALUES (${id}::uuid, ${assignment}::uuid, ${person}::uuid, ${program}::uuid,
          ${ID.position}::uuid, 'ONE_OFF', DATE '2027-06-01',
          (${from}::timestamptz AT TIME ZONE 'America/Toronto')::time,
          (${to}::timestamptz AT TIME ZONE 'America/Toronto')::time,
          ${from}::timestamptz, ${to}::timestamptz, now())`;
    }
    await tx.$executeRaw`
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, origin, local_date, local_start_time, local_end_time,
        end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
      SELECT id, revision, assignment_id, person_id, program_id, position_id, origin, local_date,
             local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
             detached, status, self_prepared, 'CREATED' FROM shift_occurrences`;
  });
  await db.$executeRaw`
    INSERT INTO users (id, email, display_name, status, credential_state, version, updated_at) VALUES
      (${ID.approver}::uuid, 'overlap.approver@example.test', 'Synthetic Approver', 'ACTIVE', 'PASSWORD_SET', 1, now()),
      (${ID.selfUser}::uuid, 'overlap.self@example.test', 'Synthetic Self', 'ACTIVE', 'PASSWORD_SET', 1, now())`;
}

/**
 * Batch 3.3 migration (`20261121120000_overlap_authorizations`): fresh install (tables, guards,
 * duplicate constraints, the published-interval index, `schedules.approve_overlap` for OWNER and
 * ADMIN only); a repeat deploy; an upgrade of a populated Batch 3.2 database in which no
 * existing row changes; and the database invariants by direct SQL (immutability, single
 * revocation, no self-approval, matching programs, active assignments, one-time duties of the
 * pair, append-only, O4 duplicates). Disposable `…_test` databases only.
 */
describe('overlap authorization migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let fresh: ScratchDatabase;
  let db: PrismaClient;

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  const insert = (
    tx: Pick<PrismaClient, '$executeRaw'>,
    o: {
      id?: string;
      kind?: string;
      from?: string | null;
      to?: string | null;
      approver?: string;
      programA?: string;
      status?: string;
      assignmentA?: string;
    } = {},
  ) => tx.$executeRaw`
    INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
      program_a_id, program_b_id, kind, valid_from, valid_to, compatibility_statement, reason,
      approver_scope, approved_by_id, status)
    VALUES (${o.id ?? crypto.randomUUID()}::uuid, ${ID.person}::uuid, ${o.assignmentA ?? ID.a}::uuid,
      ${ID.b}::uuid, ${o.programA ?? ID.school}::uuid, ${ID.hifdh}::uuid,
      ${o.kind ?? 'STANDING'}::overlap_authorization_kind, ${o.from ?? null}::date,
      ${o.to ?? null}::date, 'Synthetic compatible', 'Synthetic reason', 'ORGANIZATION',
      ${o.approver ?? ID.approver}::uuid, ${o.status ?? 'ACTIVE'}::overlap_authorization_status)`;

  beforeAll(async () => {
    fresh = await createScratchDatabase('overlapfresh');
    cleanups.push(() => fresh.drop());
    db = client(fresh.url);
    await populate(db);
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('installs fresh: tables, guards, constraints, index, permission and enums', async () => {
    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'
        AND tablename = ANY(${TABLES}) ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(TABLES);
    const triggers = await db.$queryRaw<{ t: string }[]>`
      SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid = ANY(${TABLES}::regclass[]) ORDER BY 1`;
    expect(triggers.map((r) => r.t)).toEqual([
      'overlap_authorization_occurrences_append_only',
      'overlap_authorization_occurrences_guard',
      'overlap_authorization_occurrences_no_truncate',
      'overlap_authorizations_commit_check',
      'overlap_authorizations_guard',
      'overlap_authorizations_no_delete',
      'overlap_authorizations_no_truncate',
    ]);
    for (const table of TABLES) {
      await expect(db.$executeRawUnsafe(`TRUNCATE ${table} CASCADE`), table).rejects.toThrow(
        /append-only/,
      );
    }
    expect(
      await db.$queryRaw`SELECT indexname AS i FROM pg_indexes WHERE indexname IN
        ('overlap_authorizations_standing_key', 'shift_occurrences_person_published_idx') ORDER BY 1`,
    ).toEqual([
      { i: 'overlap_authorizations_standing_key' },
      { i: 'shift_occurrences_person_published_idx' },
    ]);
    expect(
      await db.$queryRaw`SELECT contype::text AS t FROM pg_constraint
                         WHERE conname = 'overlap_authorizations_temporary_key'`,
    ).toEqual([{ t: 'x' }]);
    expect(
      await db.$queryRaw`SELECT key, status::text AS status, allowed_scopes::text AS scopes,
                                sensitivity::text AS sensitivity, delegable
                         FROM permissions WHERE key = 'schedules.approve_overlap'`,
    ).toEqual([
      {
        key: 'schedules.approve_overlap',
        status: 'ACTIVE',
        scopes: '{ORGANIZATION,PROGRAM}',
        sensitivity: 'SENSITIVE',
        delegable: true,
      },
    ]);
    expect(
      await db.$queryRaw`SELECT r.key AS role FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
                         WHERE rp.permission_key = 'schedules.approve_overlap' ORDER BY 1`,
    ).toEqual([{ role: 'ADMIN' }, { role: 'OWNER' }]);
    expect(
      await db.$queryRaw`SELECT enum_range(NULL::overlap_authorization_kind)::text AS k,
                                enum_range(NULL::overlap_authorization_status)::text AS s`,
    ).toEqual([{ k: '{STANDING,TEMPORARY,ONE_TIME}', s: '{ACTIVE,REVOKED}' }]);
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
    it('a new authorization is ACTIVE at version 1, with the assignments’ programs, in order', async () => {
      await expect(insert(db, { status: 'REVOKED' })).rejects.toThrow(/ACTIVE at version 1/);
      await expect(insert(db, { programA: ID.hifdh })).rejects.toThrow(/programs/);
      await expect(
        db.$executeRaw`
          INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
            program_a_id, program_b_id, kind, compatibility_statement, reason, approver_scope,
            approved_by_id)
          VALUES (gen_random_uuid(), ${ID.person}::uuid, ${ID.b}::uuid, ${ID.a}::uuid,
            ${ID.hifdh}::uuid, ${ID.school}::uuid, 'STANDING', 'x', 'y', 'ORGANIZATION',
            ${ID.approver}::uuid)`,
      ).rejects.toThrow(/check/i);
      // Another Person's assignment cannot be named (composite foreign key).
      await expect(insert(db, { assignmentA: ID.otherA })).rejects.toThrow();
      await expect(insert(db, { kind: 'TEMPORARY', from: '2027-01-01' })).rejects.toThrow(/check/i);
      await expect(insert(db, { kind: 'STANDING', to: '2027-01-01' })).rejects.toThrow(/check/i);
    });

    it('never approved or revoked by the Person themselves', async () => {
      await db.$executeRaw`UPDATE users SET person_id = ${ID.person}::uuid, credential_trusted = true WHERE id = ${ID.selfUser}::uuid`;
      try {
        await expect(insert(db, { approver: ID.selfUser })).rejects.toThrow(
          /overlap_authorization_self/,
        );
        const id = crypto.randomUUID();
        await insert(db, { id });
        await expect(
          db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED',
            revoked_by_id = ${ID.selfUser}::uuid, revoked_at = now(), revoke_reason = 'x',
            version = version + 1 WHERE id = ${id}::uuid`,
        ).rejects.toThrow(/overlap_authorization_self/);
        await db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED',
          revoked_by_id = ${ID.approver}::uuid, revoked_at = now(), revoke_reason = 'x',
          version = version + 1 WHERE id = ${id}::uuid`;
      } finally {
        await db.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${ID.selfUser}::uuid`;
      }
    });

    it('is immutable: only a single ACTIVE → REVOKED transition; never deleted', async () => {
      const id = crypto.randomUUID();
      await insert(db, { id });
      for (const change of [
        db.$executeRaw`UPDATE overlap_authorizations SET reason = 'changed', version = version + 1 WHERE id = ${id}::uuid`,
        db.$executeRaw`UPDATE overlap_authorizations SET valid_from = DATE '2027-01-01', version = version + 1 WHERE id = ${id}::uuid`,
        db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED', revoked_by_id = ${ID.approver}::uuid,
          revoked_at = now(), revoke_reason = 'x' WHERE id = ${id}::uuid`,
        // A revocation cannot rewrite the record it revokes.
        db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED', revoked_by_id = ${ID.approver}::uuid,
          revoked_at = now(), revoke_reason = 'x', reason = 'rewritten', version = version + 1
          WHERE id = ${id}::uuid`,
        db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED', revoked_by_id = ${ID.approver}::uuid,
          revoked_at = now(), revoke_reason = 'x', valid_from = DATE '2020-01-01', version = version + 1
          WHERE id = ${id}::uuid`,
      ]) {
        await expect(change).rejects.toThrow(/immutable/);
      }
      await db.$executeRaw`UPDATE overlap_authorizations SET status = 'REVOKED',
        revoked_by_id = ${ID.approver}::uuid, revoked_at = now(), revoke_reason = 'x',
        version = version + 1 WHERE id = ${id}::uuid`;
      await expect(
        db.$executeRaw`UPDATE overlap_authorizations SET revoke_reason = 'again', version = version + 1 WHERE id = ${id}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        db.$executeRaw`DELETE FROM overlap_authorizations WHERE id = ${id}::uuid`,
      ).rejects.toThrow(/append-only/);
    });

    it('O4: one ACTIVE STANDING per pair; ACTIVE TEMPORARY ranges never overlap; ONE_TIME coexists', async () => {
      // Earlier tests revoked theirs; a new STANDING is allowed, a second is not.
      await insert(db);
      await expect(insert(db)).rejects.toThrow(/overlap_authorizations_standing_key/);
      await insert(db, { kind: 'TEMPORARY', from: '2027-01-01', to: '2027-01-10' });
      await expect(
        insert(db, { kind: 'TEMPORARY', from: '2027-01-10', to: '2027-01-20' }),
      ).rejects.toThrow(/overlap_authorizations_temporary_key/);
      await insert(db, { kind: 'TEMPORARY', from: '2027-01-11', to: '2027-01-20' });
    });

    it('ONE_TIME names live duties of its own pair, at least one of each, append-only', async () => {
      const lone = crypto.randomUUID();
      await expect(
        db.$transaction(async (tx) => {
          await insert(tx, { id: lone, kind: 'ONE_TIME' });
          await tx.$executeRaw`
            INSERT INTO overlap_authorization_occurrences (authorization_id, occurrence_id,
              approved_start_at, approved_end_at)
            SELECT ${lone}::uuid, id, start_at, end_at FROM shift_occurrences WHERE id = ${ID.dutyA}::uuid`;
        }),
      ).rejects.toThrow(/a duty of each assignment/);
      await expect(
        db.$transaction(async (tx) => {
          const id = crypto.randomUUID();
          await insert(tx, { id, kind: 'ONE_TIME' });
          await tx.$executeRaw`
            INSERT INTO overlap_authorization_occurrences (authorization_id, occurrence_id,
              approved_start_at, approved_end_at)
            SELECT ${id}::uuid, id, start_at, end_at FROM shift_occurrences WHERE id = ${ID.dutyOther}::uuid`;
        }),
      ).rejects.toThrow(/live duties of its own two assignments/);
      const ok = crypto.randomUUID();
      await db.$transaction(async (tx) => {
        await insert(tx, { id: ok, kind: 'ONE_TIME' });
        await tx.$executeRaw`
          INSERT INTO overlap_authorization_occurrences (authorization_id, occurrence_id,
            approved_start_at, approved_end_at)
          SELECT ${ok}::uuid, id, start_at, end_at FROM shift_occurrences
          WHERE id IN (${ID.dutyA}::uuid, ${ID.dutyB}::uuid)`;
      });
      await expect(
        db.$executeRaw`UPDATE overlap_authorization_occurrences SET approved_end_at = approved_end_at + interval '1 hour'
          WHERE authorization_id = ${ok}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        db.$executeRaw`DELETE FROM overlap_authorization_occurrences WHERE authorization_id = ${ok}::uuid`,
      ).rejects.toThrow(/append-only/);
      // A STANDING authorization names no duties.
      const standing = await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM overlap_authorizations WHERE kind = 'STANDING' AND status = 'ACTIVE' LIMIT 1`;
      await expect(
        db.$executeRaw`
          INSERT INTO overlap_authorization_occurrences (authorization_id, occurrence_id,
            approved_start_at, approved_end_at)
          SELECT ${standing[0]?.id}::uuid, id, start_at, end_at FROM shift_occurrences
          WHERE id = ${ID.dutyA}::uuid`,
      ).rejects.toThrow(/one-time authorization/);
    });

    it('requires both assignments active at approval', async () => {
      await expect(
        db.$transaction(async (tx) => {
          await tx.$executeRaw`UPDATE assignments SET status = 'CANCELLED', cancelled_at = now(), version = version + 1
                               WHERE id = ${ID.b}::uuid`;
          await insert(tx, { kind: 'TEMPORARY', from: '2028-01-01', to: '2028-01-02' });
        }),
      ).rejects.toThrow(/both assignments must be active/);
    });
  });

  it('upgrades a populated Batch 3.2 database without changing any row', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_overlapupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_3_2, env));
    const prisma = client(target.toString());
    await populate(prisma);
    const fingerprint = () => prisma.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || status::text || revision || version || coalesce(published_revision::text, '-') || start_at::text || end_at::text, ',' ORDER BY id)) FROM shift_occurrences) AS duties,
        (SELECT md5(string_agg(occurrence_id::text || revision || change_reason::text, ',' ORDER BY occurrence_id, revision)) FROM shift_occurrence_revisions) AS revisions,
        (SELECT md5(string_agg(id::text || status::text || version, ',' ORDER BY id)) FROM assignments) AS assignments,
        (SELECT md5(string_agg(id::text || version, ',' ORDER BY id)) FROM persons) AS persons,
        (SELECT md5(string_agg(key || status::text, ',' ORDER BY key)) FROM permissions WHERE key NOT IN ('schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND key NOT LIKE 'attendance.%' AND key <> 'kiosks.manage') AS permissions,
        (SELECT md5(string_agg(role_id::text || permission_key, ',' ORDER BY 1)) FROM role_permissions WHERE permission_key NOT IN ('schedules.approve_overlap', 'organization.manage_safeguarding', 'schedules.read_coverage_terms') AND permission_key NOT LIKE 'attendance.%') AS role_permissions,
        (SELECT count(*)::text FROM schedule_publications) AS publications`;
    const before = await fingerprint();
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);
    expect(
      await prisma.$queryRaw`SELECT count(*)::int AS n FROM schedule_invariant_violations`,
    ).toEqual([{ n: 0 }]);
    expect(await prisma.$queryRaw`SELECT count(*)::int AS n FROM overlap_authorizations`).toEqual([
      { n: 0 },
    ]);
    // Existing overlapping drafts are untouched: detected later, never altered by the upgrade.
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/Database schema is up to date/);
  }, 180_000);
});
