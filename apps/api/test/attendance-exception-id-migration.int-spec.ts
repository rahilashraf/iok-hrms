import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { uuid7 } from '../src/scheduling/uuid7.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough, migrationsThrough } from './support/partial-migrations.js';
import { connect } from './support/schedule-sql.js';

const run = promisify(execFile);
/** The last migration before the guard (Batch 4.6-min A). */
const PREVIOUS = '20261206120000_attendance_correction_requests';
const GUARD = '20261207120000_attendance_exception_id_check';
const CONSTRAINT = 'attendance_exceptions_id_check';
/** The committed, read-only deployment check (DEPLOYMENT.md). */
const CHECK_SQL = readFile('prisma/checks/attendance-exception-id-guard.sql', 'utf8');
const MIGRATION_TIMEOUT = 180_000;

interface Db {
  readonly name: string;
  readonly url: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sql: pg.Client;
}
interface CommandResult {
  readonly ok: boolean;
  readonly output: string;
}

/**
 * PR #56, OPEN-DECISIONS §0s (PR56-EXCEPTION-ID-GUARD-DESIGN.md §5, §10): the guard migration
 * refuses a database holding any exception id that is not a random UUIDv4 (count only, nothing
 * rewritten), adds the permanent `attendance_exceptions_id_check`, fails cleanly on a lock timeout,
 * and the committed PostgreSQL check detects a missing or altered constraint that Prisma cannot.
 * Synthetic data only, disposable databases.
 */
describe('attendance exception id guard migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  });

  async function database(label: string): Promise<Db> {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_exid_${label}_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = await connect(base.toString());
    await admin.query(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    });
    return { name, url: target.toString(), env, sql: undefined as unknown as pg.Client };
  }
  async function open(db: Omit<Db, 'sql'>): Promise<Db> {
    const sql = await connect(db.url);
    cleanups.push(() => sql.end());
    return { ...db, sql };
  }
  async function prisma(env: NodeJS.ProcessEnv, ...args: string[]): Promise<CommandResult> {
    try {
      // An upgrade scenario deploys only through the migration under test (see previousRelease).
      const pinned = env.IOK_TEST_PRISMA_CONFIG;
      const command = pinned && args[0] === 'migrate' ? [...args, '--config', pinned] : args;
      const { stdout, stderr } = await run('pnpm', ['exec', 'prisma', ...command], {
        env,
        cwd: process.cwd(),
      });
      return { ok: true, output: `${stdout}\n${stderr}` };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${e.stdout ?? ''}\n${e.stderr ?? ''}` };
    }
  }
  /** A database exactly as the previous release left it. */
  async function previousRelease(label: string): Promise<Db> {
    const db = await database(label);
    cleanups.push(await deployMigrationsThrough(PREVIOUS, db.env));
    // Its later deploys apply the guard migration and nothing after it, so a later migration
    // (with its own pre-checks and columns) does not change what these upgrade cases assert.
    const { config, cleanup } = await migrationsThrough(GUARD);
    cleanups.push(cleanup);
    return open({ ...db, env: { ...db.env, IOK_TEST_PRISMA_CONFIG: config } });
  }
  /** A database with every committed migration, including the guard. */
  async function current(label: string): Promise<Db> {
    const db = await database(label);
    const deployed = await prisma(db.env, 'migrate', 'deploy');
    expect(deployed.ok, deployed.output).toBe(true);
    return open(db);
  }
  async function check(db: Db): Promise<{ constraint_ok: boolean; non_v4_rows: string }> {
    const rows = await db.sql.query<{ constraint_ok: boolean; non_v4_rows: string }>(
      await CHECK_SQL,
    );
    return rows.rows[0]!;
  }
  const constraintCount = async (db: Db) =>
    Number(
      (
        await db.sql.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_constraint WHERE conname = '${CONSTRAINT}'`,
        )
      ).rows[0]!.n,
    );
  const guardRecord = async (db: Db) =>
    (
      await db.sql.query<{ failed: boolean; rolled_back: boolean }>(
        `SELECT finished_at IS NULL AS failed, rolled_back_at IS NOT NULL AS rolled_back
         FROM _prisma_migrations WHERE migration_name = $1 ORDER BY started_at`,
        [GUARD],
      )
    ).rows;

  /** Synthetic Person and clock-out event to hang exceptions on. */
  async function subject(db: Db): Promise<{ person: string; event: string }> {
    const person = randomUUID();
    const event = randomUUID();
    const user = randomUUID();
    await db.sql.query(
      `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
       VALUES ($1, 'Synthetic', 'Identifier', 'synthetic|identifier', 'KNOWN_ADULT', now())`,
      [person],
    );
    await db.sql.query(
      `INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
       VALUES ($1, $2, 'Synthetic', 'ACTIVE', 'NONE', now())`,
      [user, `exid.${randomBytes(3).toString('hex')}@example.test`],
    );
    await db.sql.query(
      `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
         actor_user_id, reason)
       VALUES ($1, $2, 'CLOCK_OUT', 'MANUAL', now() - interval '1 hour', now(),
               attendance_local_date(now() - interval '1 hour'), $3, 'Synthetic identifier')`,
      [event, person, user],
    );
    return { person, event };
  }
  /** Raw SQL, as any path (application, fixture, operator) would write it. */
  const insertException = (
    db: Db,
    s: { person: string; event: string },
    id: string,
    dedupe: string,
    opts: { onConflict?: boolean; details?: object } = {},
  ) =>
    db.sql.query(
      `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id,
         dedupe_key, details)
       VALUES ($1, $2, attendance_local_date(now() - interval '1 hour'), 'MISSING_CLOCK_IN', 'REVIEW',
               $3, $4, $5::jsonb)
       ${opts.onConflict ? `ON CONFLICT (dedupe_key) WHERE status IN ('OPEN', 'RESOLVED', 'DISMISSED') DO NOTHING` : ''}`,
      [id, s.person, s.event, dedupe, JSON.stringify(opts.details ?? {})],
    );
  /** Every exception row and every audit row that references one, byte for byte. */
  const fingerprint = async (db: Db) =>
    (
      await db.sql.query<{ f: string }>(`
        SELECT coalesce((SELECT string_agg(row_to_json(x)::text, '|' ORDER BY x.id)
                         FROM attendance_exceptions x), '') || '#' ||
               coalesce((SELECT string_agg(row_to_json(a)::text, '|' ORDER BY a.id)
                         FROM audit_events a
                         WHERE a.subject_type = 'attendance_exception'
                            OR a.details ? 'openExceptionIds'), '') AS f`)
    ).rows[0]!.f;
  async function audit(db: Db, subjectId: string, details: object): Promise<void> {
    await db.sql.query(
      `INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
         subject_type, subject_id, details)
       VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'attendance.exception.dismissed',
               'SUCCESS', 'SEED', 'attendance_exception', $1, $2::jsonb)`,
      [subjectId, JSON.stringify(details)],
    );
  }

  it(
    'a fresh installation has the validated constraint; a repeated deploy is a no-op; Prisma and PostgreSQL agree',
    async () => {
      const db = await current('fresh');
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
      expect(await guardRecord(db)).toEqual([{ failed: false, rolled_back: false }]);
      const again = await prisma(db.env, 'migrate', 'deploy');
      expect(again.ok, again.output).toBe(true);
      expect(again.output).toContain('No pending migrations to apply');
      const status = await prisma(db.env, 'migrate', 'status');
      expect(status.ok, status.output).toBe(true);
      expect(await guardRecord(db)).toHaveLength(1);
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'upgrades a v4-only database without changing any exception, audit subject or JSON reference',
    async () => {
      const db = await previousRelease('v4only');
      const s = await subject(db);
      const [a, b] = [randomUUID(), randomUUID()];
      await insertException(db, s, a, `MISSING_CLOCK_IN:${a}`);
      await insertException(db, s, b, `MISSING_CLOCK_IN:${b}`, {
        details: { notConfirmedExceptionId: a },
      });
      await audit(db, a, { reason: 'Synthetic' });
      await audit(db, b, { openExceptionIds: [a, b] });
      const before = await fingerprint(db);
      const deployed = await prisma(db.env, 'migrate', 'deploy');
      expect(deployed.ok, deployed.output).toBe(true);
      expect(await fingerprint(db)).toBe(before);
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'refuses a database holding UUIDv7 exception ids: count only, nothing changed, later deploys blocked',
    async () => {
      const db = await previousRelease('v7');
      const s = await subject(db);
      // Two ids as an earlier build created them (time-ordered), one as this build does.
      const old = [uuid7(Date.now() - 86_400_000), uuid7(Date.now() - 3_600_000)];
      const fresh = randomUUID();
      for (const id of [...old, fresh]) await insertException(db, s, id, `MISSING_CLOCK_IN:${id}`);
      await audit(db, old[0]!, { openExceptionIds: old });
      await insertException(db, s, randomUUID(), `PRESENCE:${randomUUID()}`, {
        details: { notConfirmedExceptionId: old[1] },
      });
      const before = await fingerprint(db);

      const refused = await prisma(db.env, 'migrate', 'deploy');
      expect(refused.ok).toBe(false);
      expect(refused.output).toContain('23514');
      expect(refused.output).toContain(
        'attendance_exceptions holds 2 identifier(s) that are not random UUIDv4',
      );
      expect(refused.output).toContain('Recreate the development database');
      // No identifier, Person, event or row data in the failure.
      for (const secret of [...old, fresh, s.person, s.event]) {
        expect(refused.output).not.toContain(secret);
        expect(refused.output.toLowerCase()).not.toContain(secret.slice(0, 13));
      }
      expect(refused.output).not.toMatch(/Failing row/i);

      expect(await fingerprint(db)).toBe(before);
      expect(await constraintCount(db)).toBe(0);
      expect(await check(db)).toEqual({ constraint_ok: false, non_v4_rows: '2' });
      expect(await guardRecord(db)).toEqual([{ failed: true, rolled_back: false }]);

      const blocked = await prisma(db.env, 'migrate', 'deploy');
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toContain('P3009');
      expect(await fingerprint(db)).toBe(before);
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'a lock timeout fails cleanly; after the lock ends, `resolve --rolled-back` and a redeploy apply it',
    async () => {
      const db = await previousRelease('lock');
      const s = await subject(db);
      await insertException(db, s, randomUUID(), `MISSING_CLOCK_IN:${randomUUID()}`);
      const before = await fingerprint(db);
      const holder = await connect(db.url);
      cleanups.push(() => holder.end());
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE attendance_exceptions IN ACCESS SHARE MODE');
      const started = Date.now();
      const timedOut = await prisma(db.env, 'migrate', 'deploy');
      const elapsed = Date.now() - started;
      await holder.query('COMMIT');
      expect(timedOut.ok).toBe(false);
      expect(timedOut.output).toContain('55P03');
      expect(timedOut.output).toMatch(/lock timeout/i);
      expect(elapsed).toBeGreaterThanOrEqual(5_000);
      expect(await constraintCount(db)).toBe(0);
      expect(await fingerprint(db)).toBe(before);
      expect(await guardRecord(db)).toEqual([{ failed: true, rolled_back: false }]);
      expect((await prisma(db.env, 'migrate', 'deploy')).output).toContain('P3009');

      const resolved = await prisma(db.env, 'migrate', 'resolve', '--rolled-back', GUARD);
      expect(resolved.ok, resolved.output).toBe(true);
      const redeployed = await prisma(db.env, 'migrate', 'deploy');
      expect(redeployed.ok, redeployed.output).toBe(true);
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
      expect(await fingerprint(db)).toBe(before);
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'the PostgreSQL check detects a missing, altered or unvalidated constraint that Prisma reports as up to date',
    async () => {
      const db = await current('detect');
      const prismaClean = async () => {
        const status = await prisma(db.env, 'migrate', 'status');
        expect(status.ok, status.output).toBe(true);
        expect(status.output).toContain('Database schema is up to date');
        const diff = await prisma(
          db.env,
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        );
        expect(diff.ok, diff.output).toBe(true);
      };
      await db.sql.query(`ALTER TABLE attendance_exceptions DROP CONSTRAINT ${CONSTRAINT}`);
      await prismaClean();
      expect((await check(db)).constraint_ok).toBe(false);

      await db.sql.query(
        `ALTER TABLE attendance_exceptions ADD CONSTRAINT ${CONSTRAINT} CHECK (true)`,
      );
      await prismaClean();
      expect((await check(db)).constraint_ok).toBe(false);
      await db.sql.query(`ALTER TABLE attendance_exceptions DROP CONSTRAINT ${CONSTRAINT}`);

      await db.sql.query(
        `ALTER TABLE attendance_exceptions ADD CONSTRAINT ${CONSTRAINT}
         CHECK (substr(id::text, 15, 1) = '4' AND substr(id::text, 20, 1) IN ('8', '9', 'a', 'b')) NOT VALID`,
      );
      expect((await check(db)).constraint_ok).toBe(false);
      await db.sql.query(`ALTER TABLE attendance_exceptions VALIDATE CONSTRAINT ${CONSTRAINT}`);
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'after the migration only random UUIDv4 ids are accepted, by any path, including INSERT … ON CONFLICT',
    async () => {
      const db = await current('forms');
      const s = await subject(db);
      const refused = async (id: string, onConflict = false, dedupe = `X:${randomUUID()}`) => {
        const error = await insertException(db, s, id, dedupe, { onConflict }).then(
          () => null,
          (e: unknown) => e as { code?: string; constraint?: string },
        );
        expect(error, id).toMatchObject({ code: '23514', constraint: CONSTRAINT });
      };
      const forms: Record<string, string> = {
        v1: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
        v3: '6fa459ea-ee8a-3ca4-894e-db77e160355e',
        v5: '886313e1-3b8a-5372-9b90-0c9aee199e5d',
        v6: '1ef21d2f-1207-6660-8c4f-419efbd44d48',
        v7: uuid7(),
        v8: '0190a1b2-c3d4-8e5f-a6b7-c8d9e0f1a2b3',
        nil: '00000000-0000-0000-0000-000000000000',
        max: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      };
      for (const id of Object.values(forms)) await refused(id);
      // A v4 version nibble with a non-RFC 4122 variant (NCS, Microsoft, future).
      for (const variant of ['0', '7', 'c', 'f'])
        await refused(`3f2b9c1e-8d4a-4c7e-${variant}f1a-2b3c4d5e6f70`);

      // Accepted: random v4 from Node and from PostgreSQL; upper-case input is normalized.
      // One OPEN MISSING_CLOCK_IN per clock-out (20261209120000): each row has its own clock-out.
      const v4 = randomUUID();
      await insertException(db, s, v4, `MISSING_CLOCK_IN:${s.event}`);
      const t = await subject(db);
      await db.sql.query(
        `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, details)
         VALUES (gen_random_uuid(), $1, attendance_local_date(now() - interval '1 hour'),
                 'MISSING_CLOCK_IN', 'REVIEW', $2, $3, '{}')`,
        [t.person, t.event, `X:${randomUUID()}`],
      );
      await insertException(db, await subject(db), randomUUID().toUpperCase(), `X:${randomUUID()}`);

      // ON CONFLICT: the CHECK is evaluated before conflict handling, so a time-ordered id is
      // refused even when the row would be skipped; a v4 duplicate is skipped as before.
      await refused(uuid7(), true, `MISSING_CLOCK_IN:${s.event}`);
      const skipped = await insertException(db, s, randomUUID(), `MISSING_CLOCK_IN:${s.event}`, {
        onConflict: true,
      });
      expect(skipped.rowCount).toBe(0);
      expect(await check(db)).toEqual({ constraint_ok: true, non_v4_rows: '0' });
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'exception ids stay immutable and exceptions stay undeletable',
    async () => {
      const db = await current('immutable');
      const s = await subject(db);
      const id = randomUUID();
      await insertException(db, s, id, `MISSING_CLOCK_IN:${id}`);
      for (const next of [randomUUID(), uuid7()]) {
        await expect(
          db.sql.query('UPDATE attendance_exceptions SET id = $1 WHERE id = $2', [next, id]),
        ).rejects.toThrow(/never changes/);
      }
      await expect(
        db.sql.query('DELETE FROM attendance_exceptions WHERE id = $1', [id]),
      ).rejects.toThrow();
      expect(
        (await db.sql.query('SELECT id FROM attendance_exceptions WHERE id = $1', [id])).rowCount,
      ).toBe(1);
    },
    MIGRATION_TIMEOUT,
  );
});
