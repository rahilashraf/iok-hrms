import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { dropDatabase } from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration on `main` before Batch 4.1A (merged in rahilashraf/iok-hrms#40). */
const LAST_4_1 = '20261125130000_attendance_policy_foundation';

/**
 * Batch 4.1A migration `20261126120000_assignment_context_history`: conservative legacy
 * reconstruction (Owner instruction: provenance per interval; missing evidence of a change is
 * never proof that none happened; nothing fabricated). Synthetic data only.
 */
describe('Batch 4.1A assignment context migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('reconstructs complete revision chains, marks everything else unknown before the migration, changes no existing row, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_actxupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_1, env));
    const db = client(target.toString());

    const person = randomUUID();
    const engagement = randomUUID();
    const [progA, progB, pos1, pos2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Legacy', 'synthetic|legacy', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) VALUES (${person}::uuid, now())`;
    await db.$executeRaw`
      INSERT INTO programs (id, name, updated_at) VALUES (${progA}::uuid, 'Legacy A', now()), (${progB}::uuid, 'Legacy B', now())`;
    await db.$executeRaw`
      INSERT INTO positions (id, title, updated_at) VALUES (${pos1}::uuid, 'Legacy One', now()), (${pos2}::uuid, 'Legacy Two', now())`;
    await db.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      VALUES (${engagement}::uuid, ${person}::uuid, 'VOLUNTEER', DATE '2026-01-01', now())`;

    const t = (day: number) => new Date(Date.UTC(2026, 5, day, 15, 0, 0));
    async function legacy(
      revisions: Array<{
        kind: string;
        at: Date;
        pos: string | null;
        prog: string | null;
        programId?: string;
      }>,
      current: { pos: string; prog: string; version: number },
    ): Promise<string> {
      const id = randomUUID();
      const first = revisions[0];
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at, version)
          VALUES (${id}::uuid, ${engagement}::uuid, ${person}::uuid, ${first?.pos ?? current.pos}::uuid,
                  ${first?.prog ?? current.prog}::uuid, DATE '2026-01-01', now(), 1)`;
      });
      // Later revisions, each with its row change in one transaction (the program guard).
      for (const [i, r] of revisions.entries()) {
        await db.$transaction(async (tx) => {
          if (i > 0 && r.pos !== null && r.prog !== null) {
            await tx.$executeRaw`
              UPDATE assignments SET position_id = ${r.pos}::uuid, program_id = ${r.prog}::uuid
              WHERE id = ${id}::uuid`;
          }
          const snapshot = JSON.stringify({ positionId: r.pos, programId: r.prog });
          await tx.$executeRaw`
            INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                             change_kind, snapshot, subject_age_protected, recorded_at)
            VALUES (gen_random_uuid(), 'assignment', ${id}::uuid, ${person}::uuid,
                    ${r.programId ?? r.prog ?? current.prog}::uuid, ${i + 1}, ${r.kind},
                    ${snapshot}::jsonb, false, ${r.at})`;
        });
      }
      // The final row state (a change made outside the recorded history, where tested).
      await db.$executeRaw`
        UPDATE assignments SET position_id = ${current.pos}::uuid, version = ${current.version}
        WHERE id = ${id}::uuid`;
      return id;
    }

    const complete = await legacy(
      [
        { kind: 'created', at: t(1), pos: pos1, prog: progA },
        { kind: 'corrected', at: t(2), pos: pos1, prog: progA },
        { kind: 'transferred', at: t(3), pos: pos1, prog: progB },
        { kind: 'corrected', at: t(4), pos: pos2, prog: progB },
      ],
      { pos: pos2, prog: progB, version: 4 },
    );
    const noRevisions = await legacy([], { pos: pos1, prog: progA, version: 1 });
    const missingRevision = await legacy([{ kind: 'created', at: t(1), pos: pos1, prog: progA }], {
      pos: pos1,
      prog: progA,
      version: 2,
    });
    const changedOutside = await legacy([{ kind: 'created', at: t(1), pos: pos1, prog: progA }], {
      pos: pos2,
      prog: progA,
      version: 1,
    });
    const sameInstant = await legacy(
      [
        { kind: 'created', at: t(1), pos: pos1, prog: progA },
        { kind: 'transferred', at: t(3), pos: pos1, prog: progB },
        { kind: 'transferred', at: t(3), pos: pos1, prog: progA },
      ],
      { pos: pos1, prog: progA, version: 3 },
    );
    const notCreatedFirst = await legacy(
      [{ kind: 'corrected', at: t(1), pos: pos1, prog: progA }],
      { pos: pos1, prog: progA, version: 1 },
    );
    const snapshotWithoutIds = await legacy(
      [{ kind: 'created', at: t(1), pos: null, prog: null, programId: progA }],
      { pos: pos1, prog: progA, version: 1 },
    );

    const backwards = await legacy(
      [
        { kind: 'created', at: t(5), pos: pos1, prog: progA },
        { kind: 'transferred', at: t(2), pos: pos1, prog: progB },
      ],
      { pos: pos1, prog: progB, version: 2 },
    );
    const afterMigration = await legacy(
      [
        { kind: 'created', at: t(1), pos: pos1, prog: progA },
        { kind: 'transferred', at: new Date(Date.UTC(2099, 0, 1)), pos: pos1, prog: progB },
      ],
      { pos: pos1, prog: progB, version: 2 },
    );
    const numberGap = await legacy(
      [
        { kind: 'created', at: t(1), pos: pos1, prog: progA },
        { kind: 'corrected', at: t(2), pos: pos1, prog: progA },
      ],
      { pos: pos1, prog: progA, version: 2 },
    );
    await db.$transaction(async (tx) => {
      // Renumbering is impossible (append-only), so the gap is a third revision numbered 4.
      await tx.$executeRaw`UPDATE assignments SET version = 3 WHERE id = ${numberGap}::uuid`;
      await tx.$executeRaw`
        INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                         change_kind, snapshot, subject_age_protected, recorded_at)
        VALUES (gen_random_uuid(), 'assignment', ${numberGap}::uuid, ${person}::uuid, ${progA}::uuid, 4,
                'corrected', ${JSON.stringify({ positionId: pos1, programId: progA })}::jsonb, false, ${t(3)})`;
    });

    const fingerprint = () => db.$queryRaw<Record<string, string>[]>`
      SELECT
        (SELECT md5(string_agg(id::text || position_id::text || program_id::text || version || coalesce(end_date::text, '-'), ',' ORDER BY id)) FROM assignments) AS assignments,
        (SELECT md5(string_agg(id::text || revision || change_kind || snapshot::text || recorded_at::text, ',' ORDER BY id)) FROM workforce_revisions) AS revisions`;
    const before = await fingerprint();

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);

    const baseline = (
      await db.$queryRaw<{ at: Date }[]>`
        SELECT valid_from AS at FROM assignment_context_history WHERE provenance = 'MIGRATION_BASELINE' LIMIT 1`
    )[0]!.at;
    const rows = async (id: string) =>
      (
        await db.$queryRaw<
          {
            position_id: string | null;
            program_id: string | null;
            valid_from: Date | null;
            valid_to: Date | null;
            reliable: boolean;
            provenance: string;
            src: number | null;
          }[]
        >`SELECT h.position_id, h.program_id, h.valid_from, h.valid_to, h.reliable, h.provenance,
                 w.revision AS src
          FROM assignment_context_history h LEFT JOIN workforce_revisions w ON w.id = h.source_revision_id
          WHERE h.assignment_id = ${id}::uuid ORDER BY h.valid_from NULLS FIRST`
      ).map((r) => ({ ...r }));

    // Complete chain: one interval per recorded context, each with its source revision, up to the
    // migration instant; the non-context correction adds no interval.
    expect(await rows(complete)).toEqual([
      {
        position_id: pos1,
        program_id: progA,
        valid_from: null,
        valid_to: t(3),
        reliable: true,
        provenance: 'RECONSTRUCTED',
        src: 1,
      },
      {
        position_id: pos1,
        program_id: progB,
        valid_from: t(3),
        valid_to: t(4),
        reliable: true,
        provenance: 'RECONSTRUCTED',
        src: 3,
      },
      {
        position_id: pos2,
        program_id: progB,
        valid_from: t(4),
        valid_to: baseline,
        reliable: true,
        provenance: 'RECONSTRUCTED',
        src: 4,
      },
      // 4.1A-Q1: verified context from the migration instant, kept apart from the legacy part.
      {
        position_id: pos2,
        program_id: progB,
        valid_from: baseline,
        valid_to: null,
        reliable: true,
        provenance: 'MIGRATION_BASELINE',
        src: null,
      },
    ]);
    // Everything else: unknown before the migration, the current values only from it.
    for (const id of [
      noRevisions,
      missingRevision,
      changedOutside,
      sameInstant,
      notCreatedFirst,
      snapshotWithoutIds,
      backwards,
      afterMigration,
      numberGap,
    ]) {
      const current = await db.assignment.findUniqueOrThrow({ where: { id } });
      expect(await rows(id), id).toEqual([
        {
          position_id: null,
          program_id: null,
          valid_from: null,
          valid_to: baseline,
          reliable: false,
          provenance: 'UNKNOWN_LEGACY',
          src: null,
        },
        {
          position_id: current.positionId,
          program_id: current.programId,
          valid_from: baseline,
          valid_to: null,
          reliable: true,
          provenance: 'MIGRATION_BASELINE',
          src: null,
        },
      ]);
    }
    // The database-enforced parts, by name (a dropped guard is detected even where another
    // layer would still refuse the same write).
    expect(
      await db.$queryRaw`SELECT conname AS c, contype::text AS t FROM pg_constraint
        WHERE conrelid = 'assignment_context_history'::regclass ORDER BY 1`,
    ).toEqual([
      { c: 'assignment_context_history_assignment_fkey', t: 'f' },
      { c: 'assignment_context_history_commit_check', t: 't' },
      { c: 'assignment_context_history_interval_check', t: 'c' },
      { c: 'assignment_context_history_no_overlap', t: 'x' },
      { c: 'assignment_context_history_pkey', t: 'p' },
      { c: 'assignment_context_history_position_id_fkey', t: 'f' },
      { c: 'assignment_context_history_program_id_fkey', t: 'f' },
      { c: 'assignment_context_history_provenance_check', t: 'c' },
      { c: 'assignment_context_history_reliable_check', t: 'c' },
      { c: 'assignment_context_history_source_revision_fkey', t: 'f' },
    ]);
    expect(
      await db.$queryRaw`SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid = 'assignment_context_history'::regclass ORDER BY 1`,
    ).toEqual([
      { t: 'assignment_context_history_commit_check' },
      { t: 'assignment_context_history_insert_guard' },
      { t: 'assignment_context_history_no_delete' },
      { t: 'assignment_context_history_no_truncate' },
      { t: 'assignment_context_history_update_guard' },
    ]);
    expect(
      await db.$queryRaw`SELECT indexname AS i FROM pg_indexes
        WHERE tablename = 'assignment_context_history' AND indexdef LIKE '%UNIQUE%' ORDER BY 1`,
    ).toEqual([
      { i: 'assignment_context_history_current_key' },
      { i: 'assignment_context_history_pkey' },
    ]);
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
