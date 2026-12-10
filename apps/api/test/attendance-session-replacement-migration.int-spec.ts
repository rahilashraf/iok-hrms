import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { TEST_ENV } from './helpers.js';
import { migrationsThrough } from './support/partial-migrations.js';
import { connect } from './support/schedule-sql.js';

const run = promisify(execFile);
/** The last migration before this one (PR #57). */
const PREVIOUS = '20261208130000_function_search_path_hardening';
const MIGRATION = '20261209120000_attendance_session_replacement';
const MIGRATION_TIMEOUT = 240_000;
/**
 * The pre-existing functions the migration rebuilds from their latest committed definitions. Every
 * other pre-existing function keeps its exact definition.
 */
const REBUILT = [
  'attendance_correction_request_guard()',
  'attendance_event_insert_guard()',
  'attendance_exception_guard()',
  'session_break_guard()',
  'timed_session_guard()',
];
/**
 * Refusals of the rebuilt guards that a stricter rule replaces: an accepted request's result must
 * now be the event its decider recorded for it in the same transaction (design v4 N7), which
 * includes being the same Person's event.
 */
const SUPERSEDED_REFUSALS = ["an accepted correction request names its Person''s correction event"];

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
interface Fixture {
  readonly admin: string;
  /** Linked now (U1 ↔ P1). */
  readonly u1: string;
  readonly p1: string;
  /** Linked, then unlinked, through the audited workflow (U2 ↔ P2). */
  readonly u2: string;
  readonly p2: string;
  /** A link record for P3 whose account is unreadable. */
  readonly p3: string;
  /** A link record for U4 whose Person is unreadable. */
  readonly u4: string;
  readonly closingEvent: string;
}

const F: Fixture = {
  admin: '00000000-0000-4000-8000-00000000ad01',
  u1: '00000000-0000-4000-8000-0000000000e1',
  p1: '00000000-0000-4000-8000-0000000000f1',
  u2: '00000000-0000-4000-8000-0000000000e2',
  p2: '00000000-0000-4000-8000-0000000000f2',
  p3: '00000000-0000-4000-8000-0000000000f3',
  u4: '00000000-0000-4000-8000-0000000000e4',
  closingEvent: '00000000-0000-4000-8000-00000000c004',
};
const ev = (n: number) => `00000000-0000-4000-8000-00000000c00${n}`;

/**
 * Migration 20261209120000_attendance_session_replacement (Batch 4.6-min B, design §12–§14):
 * forward-only and additive; refuses, counts only, any state it cannot carry forward; backfills the
 * account-link history from current links and the audit trail and fails closed on what it cannot
 * attribute; rebuilds five guards from their latest committed definitions and pins every new
 * function. Disposable databases and synthetic data only.
 */
describe('attendance session replacement migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const base = new URL(process.env.DATABASE_URL ?? '');
  const suffix = randomBytes(4).toString('hex');
  /** Every migration through PREVIOUS plus the populated fixture: the previous release in use. */
  const previousTemplate = `iok_sr_prev_${suffix}_test`;
  let previousConfig = '';
  let currentConfig = '';
  let admin: pg.Client;

  const url = (name: string) => {
    const target = new URL(base);
    target.pathname = `/${name}`;
    return target.toString();
  };
  const envFor = (name: string): NodeJS.ProcessEnv => {
    const env = { ...process.env, ...TEST_ENV, DATABASE_URL: url(name) };
    assertSafeTestDatabase(env);
    return env;
  };
  async function prisma(env: NodeJS.ProcessEnv, ...args: string[]): Promise<CommandResult> {
    try {
      const { stdout, stderr } = await run('pnpm', ['exec', 'prisma', ...args], {
        env,
        cwd: process.cwd(),
      });
      return { ok: true, output: `${stdout}\n${stderr}` };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${e.stdout ?? ''}\n${e.stderr ?? ''}` };
    }
  }
  /** Deploy through this migration (and nothing later). */
  const deploy = (db: Db) => prisma(db.env, 'migrate', 'deploy', '--config', currentConfig);

  beforeAll(async () => {
    assertSafeTestDatabase(process.env);
    admin = await connect(base.toString());
    const previous = await migrationsThrough(PREVIOUS);
    const current = await migrationsThrough(MIGRATION);
    cleanups.push(previous.cleanup, current.cleanup);
    previousConfig = previous.config;
    currentConfig = current.config;
    await admin.query(`CREATE DATABASE "${previousTemplate}"`);
    const deployed = await prisma(
      envFor(previousTemplate),
      'migrate',
      'deploy',
      '--config',
      previousConfig,
    );
    expect(deployed.ok, deployed.output).toBe(true);
    const sql = await connect(url(previousTemplate));
    try {
      await populate(sql);
    } finally {
      await sql.end();
    }
  }, 300_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    await admin
      .query(`DROP DATABASE IF EXISTS "${previousTemplate}" WITH (FORCE)`)
      .catch(() => undefined);
    await admin.end();
  });

  /** A database exactly as the previous release, in use, left it. */
  async function previousRelease(label: string): Promise<Db> {
    const name = `iok_sr_${label}_${suffix}_test`;
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${previousTemplate}"`);
    const sql = await connect(url(name));
    cleanups.push(async () => {
      await sql.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    });
    return { name, url: url(name), env: envFor(name), sql };
  }
  async function empty(label: string): Promise<Db> {
    const name = `iok_sr_${label}_${suffix}_test`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const sql = await connect(url(name));
    cleanups.push(async () => {
      await sql.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    });
    return { name, url: url(name), env: envFor(name), sql };
  }

  /**
   * The previous release in use: accounts and Persons (written as fixture rows), attendance through
   * the real guards (a closed session with a break, an orphan clock-out with its MISSING_CLOCK_IN, a
   * submitted correction request) and the account-link audit trail, including records the
   * migration cannot attribute on one side.
   */
  async function populate(sql: pg.Client): Promise<void> {
    await sql.query('BEGIN');
    await sql.query('SET LOCAL session_replication_role = replica');
    for (const [id, given] of [
      [F.p1, 'Linked'],
      [F.p2, 'Former'],
      [F.p3, 'Unknown'],
    ] as const) {
      await sql.query(
        `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
         VALUES ($1, 'Synthetic', $2::text, 'synthetic|' || lower($2::text), 'KNOWN_ADULT', now())`,
        [id, given],
      );
    }
    for (const [id, person] of [
      [F.admin, null],
      [F.u1, F.p1],
      [F.u2, null],
      [F.u4, null],
    ] as const) {
      await sql.query(
        `INSERT INTO users (id, email, display_name, status, credential_state, person_id, updated_at)
         VALUES ($1, $2, 'Synthetic', 'ACTIVE', 'NONE', $3, now())`,
        [id, `sr.${id.slice(-4)}@example.test`, person],
      );
    }
    await sql.query(
      `INSERT INTO attendance_policies (id, name, created_by_id)
       VALUES ('00000000-0000-4000-8000-00000000a001', 'Synthetic org', $1)`,
      [F.admin],
    );
    await sql.query(
      `INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
       VALUES ('00000000-0000-4000-8000-00000000a002', '00000000-0000-4000-8000-00000000a001', 1,
               '2026-01-01', 'TIMED', '{}', 'Synthetic', $1)`,
      [F.admin],
    );
    // The account-link audit trail as the workflow writes it (and one failed attempt, ignored).
    const link = (
      action: string,
      subjectType: string,
      subjectId: string,
      details: object,
      outcome = 'SUCCESS',
    ) =>
      sql.query(
        `INSERT INTO audit_events (id, actor_type, actor_user_id, action, outcome, source, subject_type,
           subject_id, details, occurred_at)
         VALUES (gen_random_uuid(), 'USER', $1, $2, $3, 'API', $4, $5, $6::jsonb, $7)`,
        [
          F.admin,
          action,
          outcome,
          subjectType,
          subjectId,
          JSON.stringify(details),
          '2026-11-01T12:00:00Z',
        ],
      );
    await link('workforce.account.linked', 'person', F.p1, { userId: F.u1, personId: F.p1 });
    await link('workforce.account.linked', 'person', F.p2, { userId: F.u2, personId: F.p2 });
    await link('workforce.account.unlinked', 'person', F.p2, { userId: F.u2, personId: F.p2 });
    await link('workforce.account.linked', 'person', F.p3, { personId: F.p3 });
    await link('workforce.account.linked', 'user', F.u4, { userId: F.u4 });
    await link('workforce.account.linked', 'person', F.p1, { userId: F.u4 }, 'FAILURE');
    await sql.query('COMMIT');

    // Attendance through the previous release's guards: S 09:00-12:00 (break 10:00-10:30).
    const at = (h: string) => `2026-12-01T${h}:00-05:00`;
    await sql.query('BEGIN');
    const e = (id: string, type: string, time: string) =>
      sql.query(
        `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
           actor_user_id, reason)
         VALUES ($1, $2, $3, 'MANUAL', $4::timestamptz, now(), attendance_local_date($4::timestamptz), $5,
                 'Synthetic upgrade')`,
        [id, F.p1, type, time, F.admin],
      );
    await e(ev(1), 'CLOCK_IN', at('09:00'));
    await sql.query(
      `INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at,
         session_rules_revision_id, max_session_minutes, updated_at)
       VALUES ('00000000-0000-4000-9000-00000000d001', $1, '2026-12-01', $2, $3::timestamptz, $3::timestamptz + interval '16 hours',
               '00000000-0000-4000-8000-00000000a002', 960, now())`,
      [F.p1, ev(1), at('09:00')],
    );
    await e(ev(2), 'BREAK_START', at('10:00'));
    await sql.query(
      `INSERT INTO session_breaks (id, session_id, person_id, start_event_id, start_at, updated_at)
       VALUES ('00000000-0000-4000-a000-00000000d001', '00000000-0000-4000-9000-00000000d001', $1, $2, $3, now())`,
      [F.p1, ev(2), at('10:00')],
    );
    await e(ev(3), 'BREAK_END', at('10:30'));
    await sql.query(
      `UPDATE session_breaks SET end_event_id = $1, end_at = $2 WHERE id = '00000000-0000-4000-a000-00000000d001'`,
      [ev(3), at('10:30')],
    );
    await e(F.closingEvent, 'CLOCK_OUT', at('12:00'));
    await sql.query(
      `UPDATE timed_sessions SET status = 'CLOSED', end_event_id = $1, end_at = $2
       WHERE id = '00000000-0000-4000-9000-00000000d001'`,
      [F.closingEvent, at('12:00')],
    );
    await sql.query('COMMIT');
    // An orphan clock-out with its MISSING_CLOCK_IN, and a submitted request by the linked account.
    await e(ev(5), 'CLOCK_OUT', '2026-12-02T17:00:00-05:00');
    await sql.query(
      `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, updated_at)
       VALUES ('00000000-0000-4000-b000-00000000d001', $1, '2026-12-02', 'MISSING_CLOCK_IN', 'REVIEW', $2::uuid,
               'MISSING_CLOCK_IN:' || $2::text, now())`,
      [F.p1, ev(5)],
    );
    await sql.query(
      `INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date, kind,
         proposed, reason, updated_at)
       VALUES ('00000000-0000-4000-c000-00000000d001', $1, $2, '2026-12-02', 'MISSING_PUNCH',
               '{"type":"CLOCK_IN","occurredAt":"2026-12-02T09:00:00-05:00"}', 'Synthetic request', now())`,
      [F.p1, F.u1],
    );
  }

  const columns = async (db: Db) =>
    (
      await db.sql.query<{ t: string; c: string }>(
        `SELECT table_name AS t, column_name AS c FROM information_schema.columns
         WHERE table_schema = 'public' ORDER BY 1, 2`,
      )
    ).rows;
  /** Every row of every pre-existing table, restricted to the columns it had before. */
  async function contents(db: Db, before: Array<{ t: string; c: string }>): Promise<string> {
    const tables = [...new Set(before.map((r) => r.t))].filter((t) => t !== '_prisma_migrations');
    const parts: string[] = [];
    for (const t of tables) {
      const cols = before.filter((r) => r.t === t).map((r) => r.c);
      const r = await db.sql.query<{ h: string | null; n: string }>(
        `SELECT md5(string_agg(j::text, '|' ORDER BY j::text)) AS h, count(*) AS n
         FROM (SELECT (SELECT jsonb_object_agg(k, v) FROM jsonb_each(to_jsonb(x)) AS kv(k, v)
                       WHERE k = ANY ($1::text[])) AS j FROM "${t}" x) z`,
        [cols],
      );
      parts.push(`${t}:${r.rows[0]!.n}:${r.rows[0]!.h ?? ''}`);
    }
    return parts.join('\n');
  }
  const functionDefinitions = async (db: Db) =>
    new Map(
      (
        await db.sql.query<{ f: string; d: string }>(
          `SELECT p.oid::regprocedure::text AS f, pg_get_functiondef(p.oid) AS d FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
        )
      ).rows.map((r) => [r.f, r.d]),
    );
  const refusals = (definition: string) =>
    new Set(definition.match(/RAISE EXCEPTION '(?:[^']|'')*'/g)?.map((m) => m.slice(17, -1)) ?? []);
  const migrationRecord = async (db: Db) =>
    (
      await db.sql.query<{ failed: boolean }>(
        `SELECT finished_at IS NULL AS failed FROM _prisma_migrations WHERE migration_name = $1
         ORDER BY started_at`,
        [MIGRATION],
      )
    ).rows;
  const applied = async (db: Db) =>
    (
      await db.sql.query<{ history: string | null; origin: string }>(
        `SELECT to_regclass('public.user_person_link_history')::text AS history,
                (SELECT count(*) FROM information_schema.columns
                 WHERE table_name = 'timed_sessions' AND column_name = 'origin')::text AS origin`,
      )
    ).rows[0]!;

  it(
    'upgrades the previous release in use: existing rows and other functions unchanged, five guards rebuilt keeping their refusals',
    async () => {
      const db = await previousRelease('upgrade');
      const beforeColumns = await columns(db);
      const beforeData = await contents(db, beforeColumns);
      const beforeFunctions = await functionDefinitions(db);
      expect(beforeFunctions.size).toBe(116);

      const deployed = await deploy(db);
      expect(deployed.ok, deployed.output).toBe(true);
      expect(await contents(db, beforeColumns)).toBe(beforeData);
      const status = await prisma(db.env, 'migrate', 'status', '--config', currentConfig);
      expect(status.output).toContain('Database schema is up to date');

      // Additive only: every column is kept; new columns default for existing rows.
      const after = await columns(db);
      for (const c of beforeColumns) expect(after).toContainEqual(c);
      const sessions = await db.sql.query(
        `SELECT origin, replaces_session_id, void_reason, voided_by_event_id, voided_at, created_xid
         FROM timed_sessions`,
      );
      expect(sessions.rows).toEqual([
        {
          origin: 'CAPTURE',
          replaces_session_id: null,
          void_reason: null,
          voided_by_event_id: null,
          voided_at: null,
          created_xid: null,
        },
      ]);

      // Functions: 16 new; 5 rebuilt; every other definition byte for byte the same.
      const afterFunctions = await functionDefinitions(db);
      expect(afterFunctions.size).toBe(132);
      const changed = [...beforeFunctions]
        .filter(([f, d]) => afterFunctions.get(f) !== d)
        .map(([f]) => f);
      expect(changed.sort()).toEqual(REBUILT);
      for (const f of REBUILT) {
        const kept = refusals(afterFunctions.get(f)!);
        const lost = [...refusals(beforeFunctions.get(f)!)].filter(
          (m) => !kept.has(m) && !SUPERSEDED_REFUSALS.includes(m),
        );
        expect(lost, `${f} keeps every earlier refusal`).toEqual([]);
      }
      for (const f of afterFunctions.keys())
        expect(afterFunctions.get(f)!, f).toContain(
          "SET search_path TO 'pg_catalog', 'public', 'pg_temp'",
        );

      // The superseding rule still refuses an accepted request naming another Person's event.
      await db.sql.query('BEGIN');
      const refused = await db.sql
        .query(
          `UPDATE attendance_correction_requests SET status = 'ACCEPTED', decided_by_id = $1,
             decision_reason = 'Synthetic', decided_at = now(), result_event_id = $2, version = version + 1
           WHERE id = '00000000-0000-4000-c000-00000000d001'`,
          [F.admin, F.closingEvent],
        )
        .then(
          () => null,
          (e: Error) => e.message,
        );
      await db.sql.query('ROLLBACK');
      expect(refused).toBe(
        'an accepted correction request names the event its decider recorded for it',
      );
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'backfills the account-link history from current links and the audit trail; what it cannot attribute fails closed',
    async () => {
      const db = await previousRelease('links');
      const deployed = await deploy(db);
      expect(deployed.ok, deployed.output).toBe(true);
      const history = await db.sql.query<{
        user_id: string | null;
        person_id: string | null;
        linked: boolean;
        source: string;
      }>(
        `SELECT user_id, person_id, linked, source FROM user_person_link_history
         ORDER BY source, user_id NULLS FIRST, person_id NULLS FIRST, linked`,
      );
      expect(history.rows).toEqual([
        { user_id: F.u1, person_id: F.p1, linked: true, source: 'AUDIT_BACKFILL' },
        { user_id: F.u2, person_id: F.p2, linked: false, source: 'AUDIT_BACKFILL' },
        { user_id: F.u2, person_id: F.p2, linked: true, source: 'AUDIT_BACKFILL' },
        { user_id: null, person_id: F.p3, linked: true, source: 'AUDIT_UNATTRIBUTABLE' },
        { user_id: F.u4, person_id: null, linked: true, source: 'AUDIT_UNATTRIBUTABLE' },
        { user_id: F.u1, person_id: F.p1, linked: true, source: 'CURRENT_AT_MIGRATION' },
      ]);
      const ever = async (user: string, person: string) =>
        (
          await db.sql.query<{ v: boolean }>('SELECT attendance_account_ever_linked($1, $2) AS v', [
            user,
            person,
          ])
        ).rows[0]!.v;
      expect(await ever(F.u1, F.p1)).toBe(true); // current
      expect(await ever(F.u2, F.p2)).toBe(true); // former, from the audit trail
      expect(await ever(F.admin, F.p1)).toBe(false);
      expect(await ever(F.admin, F.p2)).toBe(false);
      // Fail closed: P3's account is unknown (any account), U4's Person is unknown (any Person).
      expect(await ever(F.admin, F.p3)).toBe(true);
      expect(await ever(F.u4, F.p1)).toBe(true);

      // The history is append-only, and every later link change is recorded by the database.
      await expect(db.sql.query('DELETE FROM user_person_link_history')).rejects.toThrow(
        /append-only/,
      );
      await expect(db.sql.query('TRUNCATE user_person_link_history')).rejects.toThrow(
        /append-only/,
      );
      await expect(
        db.sql.query(`UPDATE user_person_link_history SET linked = NOT linked`),
      ).rejects.toThrow(/append-only/);
      await expect(
        db.sql.query(`UPDATE users SET id = $1 WHERE id = $2`, [randomUUID(), F.u1]),
      ).rejects.toThrow();
      await expect(
        db.sql.query(`UPDATE persons SET id = $1 WHERE id = $2`, [randomUUID(), F.p1]),
      ).rejects.toThrow();

      // Later link changes, including ones made outside the API, are recorded by the database:
      // a reassigned account stays linked to its former Person, and a transient link inside one
      // transaction still counts. The age category of the Person makes no difference.
      const p5 = '00000000-0000-4000-8000-0000000000f5';
      await db.sql.query('BEGIN');
      await db.sql.query('SET LOCAL session_replication_role = replica');
      await db.sql.query(
        `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
         VALUES ($1, 'Synthetic', 'Reassigned', 'synthetic|reassigned', 'KNOWN_MINOR', now())`,
        [p5],
      );
      await db.sql.query('COMMIT');
      await db.sql.query('UPDATE users SET person_id = $1 WHERE id = $2', [p5, F.u2]);
      await db.sql.query('UPDATE users SET person_id = NULL WHERE id = $1', [F.u2]);
      await db.sql.query('BEGIN');
      await db.sql.query('UPDATE users SET person_id = $1 WHERE id = $2', [p5, F.admin]);
      await db.sql.query('UPDATE users SET person_id = NULL WHERE id = $1', [F.admin]);
      await db.sql.query('COMMIT');
      const changes = await db.sql.query<{ user_id: string; person_id: string; linked: boolean }>(
        `SELECT user_id, person_id, linked FROM user_person_link_history
         WHERE source = 'LINK_CHANGE' ORDER BY user_id, linked DESC`,
      );
      expect(changes.rows).toEqual([
        { user_id: F.u2, person_id: p5, linked: true },
        { user_id: F.u2, person_id: p5, linked: false },
        { user_id: F.admin, person_id: p5, linked: true },
        { user_id: F.admin, person_id: p5, linked: false },
      ]);
      expect(await ever(F.u2, F.p2)).toBe(true); // the former Person, after reassignment
      expect(await ever(F.u2, p5)).toBe(true);
      expect(await ever(F.admin, p5)).toBe(true); // transient, within one transaction
      expect(await ever(F.admin, F.p1)).toBe(false); // unrelated Persons stay administrable
      expect(await ever(F.u1, p5)).toBe(false);
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'a fresh installation: every attendance table takes the Person lock first, the commit-time checks are deferred, the history table is empty',
    async () => {
      const db = await empty('fresh');
      const deployed = await deploy(db);
      expect(deployed.ok, deployed.output).toBe(true);
      expect(
        (await db.sql.query('SELECT count(*)::int AS n FROM user_person_link_history')).rows,
      ).toEqual([{ n: 0 }]);
      // PostgreSQL fires same-event triggers in name order: the Person lock (…_a_…) comes first,
      // then (attendance_events) the D-16 self-entry guard (…_b_…), then the other guards.
      const triggers = await db.sql.query<{ t: string; g: string[] }>(
        `SELECT c.relname AS t, array_agg(tg.tgname::text ORDER BY tg.tgname) AS g
         FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid
         WHERE NOT tg.tgisinternal AND (tg.tgtype & 2) <> 0 AND (tg.tgtype & 1) <> 0
           AND (tg.tgtype & 4) <> 0
           AND c.relname IN ('attendance_events', 'timed_sessions', 'session_breaks', 'attendance_exceptions')
         GROUP BY 1 ORDER BY 1`,
      );
      expect(triggers.rows).toEqual([
        {
          t: 'attendance_events',
          g: [
            'attendance_events_a_chain_lock',
            'attendance_events_b_manual_self_entry',
            'attendance_events_insert_guard',
          ],
        },
        {
          t: 'attendance_exceptions',
          g: ['attendance_exceptions_a_person_lock', 'attendance_exceptions_guard'],
        },
        { t: 'session_breaks', g: ['session_breaks_a_person_lock', 'session_breaks_guard'] },
        { t: 'timed_sessions', g: ['timed_sessions_a_person_lock', 'timed_sessions_guard'] },
      ]);
      const deferred = await db.sql.query<{ g: string; deferrable: boolean; deferred: boolean }>(
        `SELECT tgname AS g, tgdeferrable AS deferrable, tginitdeferred AS deferred FROM pg_trigger
         WHERE tgname LIKE '%reconstruction_check' OR tgname = 'session_breaks_auto_close_check'
         ORDER BY 1`,
      );
      expect(deferred.rows).toEqual(
        [
          'attendance_correction_requests_reconstruction_check',
          'attendance_events_reconstruction_check',
          'attendance_exceptions_reconstruction_check',
          'session_breaks_auto_close_check',
          'session_breaks_reconstruction_check',
          'timed_sessions_reconstruction_check',
        ].map((g) => ({ g, deferrable: true, deferred: true })),
      );
      // The Person lock enforces READ COMMITTED: a stricter level would not see concurrent writes.
      await db.sql.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await expect(
        db.sql.query(
          `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, dedupe_key, updated_at)
           VALUES (gen_random_uuid(), gen_random_uuid(), '2026-12-01', 'LONG_SESSION', 'REVIEW', 'x', now())`,
        ),
      ).rejects.toThrow(/READ COMMITTED/);
      await db.sql.query('ROLLBACK');
    },
    MIGRATION_TIMEOUT,
  );

  const P_SESSION = '00000000-0000-4000-9000-00000000d001';
  const refusalCases: Array<{ name: string; setup: string; message: string }> = [
    {
      name: 'a VOID session',
      setup: `UPDATE timed_sessions SET status = 'VOID' WHERE id = '${P_SESSION}'`,
      message: 'timed_sessions holds 1 VOID session(s) created outside the application',
    },
    {
      name: 'a CORRECTION event',
      setup: `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
                actor_user_id, reason, supersedes_event_id, corrected_occurred_at)
              VALUES (gen_random_uuid(), '${F.p1}', 'CORRECTION', 'MANUAL', now(), now(), '2026-12-09',
                      '${F.admin}', 'Synthetic', '${ev(1)}', '2026-12-01T09:05:00-05:00')`,
      message:
        'attendance_events holds 1 CORRECTION or VOID event(s) created outside the application',
    },
    {
      name: 'an auto-closed break not ending at its session’s clock-out',
      setup: `UPDATE session_breaks SET auto_closed = true`,
      message:
        "session_breaks holds 1 auto-closed break(s) not ending at their session's clock-out",
    },
    {
      name: 'two OPEN MISSING_CLOCK_IN for one clock-out',
      setup: `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, updated_at)
              VALUES (gen_random_uuid(), '${F.p1}', '2026-12-02', 'MISSING_CLOCK_IN', 'REVIEW', '${ev(5)}', 'other', now())`,
      message: '1 clock-out(s) have more than one OPEN MISSING_CLOCK_IN',
    },
    {
      name: 'an OPEN MISSING_CLOCK_IN not dated by its clock-out',
      setup: `UPDATE attendance_exceptions SET local_date = '2026-12-03' WHERE type = 'MISSING_CLOCK_IN'`,
      message: '1 OPEN MISSING_CLOCK_IN exception(s) are not dated by their clock-out',
    },
    {
      name: 'a MISSING_CLOCK_OUT naming no session',
      // The subject check accepts an event instead of a session; only the session is usable.
      setup: `INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id, dedupe_key, updated_at)
              VALUES (gen_random_uuid(), '${F.p1}', '2026-12-01', 'MISSING_CLOCK_OUT', 'BLOCKS_APPROVAL', '${ev(1)}', 'mco', now())`,
      message: '1 MISSING_CLOCK_OUT exception(s) name no session',
    },
    {
      name: 'an account-link audit record naming neither a readable account nor a readable Person',
      setup: `INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source, subject_type, subject_id, details)
              VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'workforce.account.unlinked', 'SUCCESS', 'SEED', 'user',
                      'not-a-uuid', '{"userId":"unknown"}')`,
      message:
        '1 account-link audit record(s) name neither a readable account nor a readable Person',
    },
  ];
  for (const c of refusalCases) {
    it(
      `refuses, counts only and changing nothing, ${c.name}`,
      async () => {
        const db = await previousRelease(`pre${refusalCases.indexOf(c)}`);
        await db.sql.query('BEGIN');
        // The out-of-band state the pre-check exists for: written past the previous guards.
        await db.sql.query('SET LOCAL session_replication_role = replica');
        await db.sql.query(c.setup);
        await db.sql.query('COMMIT');
        const before = await contents(db, await columns(db));
        const refused = await deploy(db);
        expect(refused.ok).toBe(false);
        expect(refused.output).toContain(c.message);
        expect(refused.output).toContain('Incident review required before deploying');
        expect(await applied(db)).toEqual({ history: null, origin: '0' });
        expect(await contents(db, await columns(db))).toBe(before);
        expect(await migrationRecord(db)).toEqual([{ failed: true }]);
        expect((await deploy(db)).output).toContain('P3009');
      },
      MIGRATION_TIMEOUT,
    );
  }

  it(
    'a lock timeout fails cleanly; after the lock ends, `resolve --rolled-back` and a redeploy apply it',
    async () => {
      const db = await previousRelease('lock');
      const holder = await connect(db.url);
      cleanups.push(() => holder.end().catch(() => undefined));
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE attendance_events IN ACCESS SHARE MODE');
      const timedOut = await deploy(db);
      await holder.query('ROLLBACK');
      expect(timedOut.ok).toBe(false);
      expect(timedOut.output).toMatch(/lock timeout|55P03/);
      expect(await applied(db)).toEqual({ history: null, origin: '0' });
      const resolved = await prisma(
        db.env,
        'migrate',
        'resolve',
        '--rolled-back',
        MIGRATION,
        '--config',
        currentConfig,
      );
      expect(resolved.ok, resolved.output).toBe(true);
      const redeployed = await deploy(db);
      expect(redeployed.ok, redeployed.output).toBe(true);
      expect(await applied(db)).toEqual({ history: 'user_person_link_history', origin: '1' });
    },
    MIGRATION_TIMEOUT,
  );
});
