import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough, migrationsThrough } from './support/partial-migrations.js';
import { connect } from './support/schedule-sql.js';

const run = promisify(execFile);
/** The last migration before the hardening (PR #56). */
const PREVIOUS = '20261207120000_attendance_exception_id_check';
const HARDENING = '20261208130000_function_search_path_hardening';
const PIN = 'search_path=pg_catalog, public, pg_temp';
/** The committed, read-only deployment check (DEPLOYMENT.md, checklist D-16). */
const CHECK_SQL = readFile('prisma/checks/function-search-path.sql', 'utf8');
/** Application functions on `main` 9428e70, the inventory the hardening migration pins. */
const HARDENED = 116;
/**
 * Application functions after every committed migration (the hardening's 116, the 16 pinned
 * functions of 20261209120000_attendance_session_replacement, the 8 of
 * 20261213120000_attendance_approvals, the 5 of 20261215120000_attendance_recalculations and the
 * 3 of 20261216130000_attendance_allocation_decisions).
 * A later migration that adds a (pinned) function updates
 * this and the expectations in the check and DEPLOYMENT D-16.
 */
const INVENTORY = 148;
/** Extension member functions (citext 1.6, btree_gist 1.7, plpgsql): a hidden function changes them. */
const EXTENSIONS =
  'btree_gist 1.7: 188 functions, 264 members; citext 1.6: 47 functions, 89 members; plpgsql 1.0: 3 functions, 4 members';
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
interface Check {
  application_functions: string;
  unpinned_count: string;
  unpinned: string[];
  security_definer_count: string;
  security_definer: string[];
  other_application_objects: string[];
  extension_members: string;
}

/**
 * OPEN-DECISIONS §0u (Batch 4.6-min B design D-19): every application function pins
 * `search_path = pg_catalog, public, pg_temp`, so a caller's search_path or temporary objects can
 * no longer change which relation, function or operator a guard uses. The migration changes only
 * the functions' configuration, and the committed PostgreSQL check detects a lost pin (for example
 * a CREATE OR REPLACE without the SET clause) that Prisma cannot see. Synthetic data only,
 * disposable databases.
 */
describe('function search_path hardening migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  });

  async function database(label: string): Promise<Omit<Db, 'sql'>> {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_fsp_${label}_${randomBytes(4).toString('hex')}_test`;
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
    return { name, url: target.toString(), env };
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
    // Its later deploys apply the hardening migration and nothing after it, so a later migration
    // (with its own pre-checks and columns) does not change what these upgrade cases assert.
    const { config, cleanup } = await migrationsThrough(HARDENING);
    cleanups.push(cleanup);
    return open({ ...db, env: { ...db.env, IOK_TEST_PRISMA_CONFIG: config } });
  }
  /** A database with every committed migration, including the hardening. */
  async function current(label: string): Promise<Db> {
    const db = await database(label);
    const deployed = await prisma(db.env, 'migrate', 'deploy');
    expect(deployed.ok, deployed.output).toBe(true);
    return open(db);
  }
  const check = async (sql: pg.Client): Promise<Check> =>
    (await sql.query<Check>(await CHECK_SQL)).rows[0]!;
  const clean = (n: number = INVENTORY): Check => ({
    application_functions: String(n),
    unpinned_count: '0',
    unpinned: [],
    security_definer_count: '0',
    security_definer: [],
    other_application_objects: [],
    extension_members: EXTENSIONS,
  });
  const hardeningRecord = async (db: Db) =>
    (
      await db.sql.query<{ failed: boolean }>(
        `SELECT finished_at IS NULL AS failed FROM _prisma_migrations
         WHERE migration_name = $1 ORDER BY started_at`,
        [HARDENING],
      )
    ).rows;
  /** Every attribute of every application function except its configuration. */
  const definitions = async (db: Db) =>
    (
      await db.sql.query<{ f: string }>(`
        SELECT string_agg(p.oid::regprocedure::text || '=' || md5(row(p.proname, p.pronamespace,
                 p.proowner, p.prolang, p.procost, p.prorows, p.provariadic, p.prosupport, p.prokind,
                 p.prosecdef, p.proleakproof, p.proisstrict, p.proretset, p.provolatile,
                 p.proparallel, p.pronargs, p.pronargdefaults, p.prorettype, p.proargtypes,
                 p.proallargtypes, p.proargmodes, p.proargnames, p.proargdefaults, p.prosrc,
                 p.probin, p.prosqlbody, p.proacl)::text), '|' ORDER BY p.oid::regprocedure::text) AS f
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'`)
    ).rows[0]!.f;
  /** Triggers, constraints and indexes that use the functions. */
  const dependents = async (db: Db) =>
    (
      await db.sql.query<{ f: string }>(`
        SELECT coalesce((SELECT string_agg(tgrelid::regclass || '.' || tgname || ':' || tgenabled::text
                           || ':' || pg_get_triggerdef(oid), '|' ORDER BY tgrelid::regclass::text, tgname)
                         FROM pg_trigger WHERE NOT tgisinternal), '') || '#' ||
               coalesce((SELECT string_agg(conrelid::regclass || '.' || conname || ':' || convalidated
                           || ':' || pg_get_constraintdef(oid), '|' ORDER BY conrelid::regclass::text, conname)
                         FROM pg_constraint WHERE connamespace = 'public'::regnamespace), '') || '#' ||
               coalesce((SELECT string_agg(indexrelid::regclass || ':' || indisvalid || ':'
                           || pg_get_indexdef(indexrelid), '|' ORDER BY indexrelid::regclass::text)
                         FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
                         WHERE c.relnamespace = 'public'::regnamespace), '') AS f`)
    ).rows[0]!.f;
  /** Every row of every application table, byte for byte. */
  async function contents(db: Db): Promise<string> {
    const tables = (
      await db.sql.query<{ t: string }>(
        `SELECT quote_ident(relname) AS t FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
           AND relname <> '_prisma_migrations'
         ORDER BY relname`,
      )
    ).rows.map((r) => r.t);
    const parts: string[] = [];
    for (const t of tables) {
      const r = await db.sql.query<{ h: string | null; n: string }>(
        `SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) AS h, count(*) AS n FROM ${t} x`,
      );
      parts.push(`${t}:${r.rows[0]!.n}:${r.rows[0]!.h ?? ''}`);
    }
    return parts.join('\n');
  }

  /** A Person and a user, written as fixtures (guards bypassed only for the setup rows). */
  async function people(db: Db): Promise<{ person: string; user: string }> {
    const person = randomUUID();
    const user = randomUUID();
    await db.sql.query('BEGIN');
    await db.sql.query('SET LOCAL session_replication_role = replica');
    await db.sql.query(
      `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
       VALUES ($1, 'Synthetic', 'Pinned', 'synthetic|pinned', 'KNOWN_ADULT', now())`,
      [person],
    );
    await db.sql.query(
      `INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
       VALUES ($1, $2, 'Synthetic', 'ACTIVE', 'NONE', now())`,
      [user, `fsp.${randomBytes(3).toString('hex')}@example.test`],
    );
    await db.sql.query('COMMIT');
    return { person, user };
  }
  /**
   * An attendance event at 2026-12-08 12:00 UTC (07:00 on 2026-12-08 in the organization's
   * America/Toronto default), recorded with the given local date through the real insert guard,
   * which refuses any date other than `attendance_local_date(occurred_at)`.
   */
  const event = (sql: pg.Client, who: { person: string; user: string }, localDate: string) =>
    sql.query(
      `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
         local_date, actor_user_id, reason)
       VALUES ($1, $2, 'CLOCK_OUT', 'MANUAL', '2026-12-08T12:00:00Z', '2026-12-08T12:00:01Z',
               $3, $4, 'Synthetic search_path probe')`,
      [randomUUID(), who.person, localDate, who.user],
    );
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => (e as { code?: string; message?: string }) ?? null,
    );
  /**
   * The three ways a caller could redirect an unpinned function: a temporary table (pg_temp is
   * searched first for relations when it is not listed), a schema placed ahead of `public`, and a
   * function shadowing a built-in when the caller lists its schema before pg_catalog. Each probe
   * runs in its own connection and rolls back. Returns what each redirection achieved.
   */
  async function probes(db: Db): Promise<Record<string, unknown>> {
    const who = await people(db);
    const sql = await connect(db.url);
    try {
      const out: Record<string, unknown> = {};
      // The guard's own date (America/Toronto): always accepted.
      await sql.query('BEGIN');
      out.genuine = await refusal(event(sql, who, '2026-12-08'));
      await sql.query('ROLLBACK');

      // 1. Temporary table named like an application table: a forged organization time zone
      //    (UTC+14) makes the guard accept a local date one day later.
      await sql.query('BEGIN');
      await sql.query(`CREATE TEMP TABLE organizations ("timezone" text) ON COMMIT DROP`);
      await sql.query(`INSERT INTO organizations VALUES ('Pacific/Kiritimati')`);
      out.tempTableDate = (
        await sql.query<{ d: string }>(
          `SELECT attendance_local_date('2026-12-08T12:00:00Z')::text AS d`,
        )
      ).rows[0]!.d;
      out.tempTableForgedEvent = (await refusal(event(sql, who, '2026-12-09'))) === null;
      await sql.query('ROLLBACK');

      // 2. A schema ahead of public in the caller's search_path.
      await sql.query('BEGIN');
      await sql.query(`CREATE SCHEMA fsp_shadow`);
      await sql.query(`CREATE TABLE fsp_shadow.organizations ("timezone" text)`);
      await sql.query(`INSERT INTO fsp_shadow.organizations VALUES ('Pacific/Kiritimati')`);
      await sql.query(`SET LOCAL search_path = fsp_shadow, public`);
      out.schemaDate = (
        await sql.query<{ d: string }>(
          `SELECT attendance_local_date('2026-12-08T12:00:00Z')::text AS d`,
        )
      ).rows[0]!.d;
      out.schemaForgedEvent = (await refusal(event(sql, who, '2026-12-09'))) === null;
      await sql.query('ROLLBACK');

      // 3. A function shadowing the built-in now() when the caller lists its schema first.
      await sql.query('BEGIN');
      await sql.query(`CREATE SCHEMA fsp_builtin`);
      await sql.query(
        `CREATE FUNCTION fsp_builtin.now() RETURNS timestamptz LANGUAGE sql
         AS $$ SELECT '1999-01-01T12:00:00Z'::timestamptz $$`,
      );
      await sql.query(`SET LOCAL search_path = fsp_builtin, pg_catalog, public`);
      out.builtinToday = (
        await sql.query<{ d: string }>(`SELECT public.organization_today()::text AS d`)
      ).rows[0]!.d;
      await sql.query('ROLLBACK');
      return out;
    } finally {
      await sql.end();
    }
  }

  it(
    'a fresh installation pins every application function; a repeated deploy is a no-op; the shared test database is pinned',
    async () => {
      const db = await current('fresh');
      expect(await check(db.sql)).toEqual(clean());
      expect(await hardeningRecord(db)).toEqual([{ failed: false }]);
      const configs = await db.sql.query<{ c: string[] | null; n: string }>(
        `SELECT p.proconfig AS c, count(*) AS n FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND NOT EXISTS (
           SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
         GROUP BY 1`,
      );
      expect(configs.rows).toEqual([{ c: [PIN], n: String(INVENTORY) }]);
      // Extension functions (citext, btree_gist) are not application functions: untouched.
      const extension = await db.sql.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_proc p JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
         WHERE p.pronamespace = 'public'::regnamespace AND p.proconfig IS NOT NULL`,
      );
      expect(extension.rows[0]!.n).toBe('0');
      const again = await prisma(db.env, 'migrate', 'deploy');
      expect(again.ok, again.output).toBe(true);
      expect(again.output).toContain('No pending migrations to apply');
      expect(await hardeningRecord(db)).toHaveLength(1);

      // Every integration run (and CI) also checks the shared, fully migrated test database, so a
      // later migration that adds or replaces a function without the pin fails the suite.
      assertSafeTestDatabase(process.env);
      const shared = await connect(process.env.DATABASE_URL ?? '');
      try {
        const result = await check(shared);
        expect(result.unpinned, 'functions without the search_path pin').toEqual([]);
        expect(result.security_definer).toEqual([]);
      } finally {
        await shared.end();
      }
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'upgrading a populated database changes only function configuration: definitions, privileges, triggers, constraints, indexes and data are identical',
    async () => {
      const db = await previousRelease('upgrade');
      // Populate through the real guards: Persons, users, attendance evidence across dates.
      const who = await people(db);
      for (const d of ['2026-12-07', '2026-12-08']) {
        await db.sql.query(
          `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
             local_date, actor_user_id, reason)
           VALUES ($1, $2, 'CLOCK_IN', 'MANUAL', $3::timestamptz, $3::timestamptz + interval '1 s',
                   attendance_local_date($3::timestamptz), $4, 'Synthetic upgrade')`,
          [randomUUID(), who.person, `${d}T14:00:00Z`, who.user],
        );
      }
      await db.sql.query(
        `INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source, subject_type, subject_id, details)
         VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'attendance.exception.dismissed', 'SUCCESS',
                 'SEED', 'person', $1, '{}'::jsonb)`,
        [who.person],
      );
      const before = await check(db.sql);
      expect(before.unpinned_count).toBe(String(HARDENED));
      expect(before.security_definer_count).toBe('0');
      const [defs, deps, data] = [await definitions(db), await dependents(db), await contents(db)];

      const deployed = await prisma(db.env, 'migrate', 'deploy');
      expect(deployed.ok, deployed.output).toBe(true);
      expect(await check(db.sql)).toEqual(clean(HARDENED));
      expect(await definitions(db)).toBe(defs);
      expect(await dependents(db)).toBe(deps);
      expect(await contents(db)).toBe(data);
      const status = await prisma(db.env, 'migrate', 'status');
      expect(status.ok, status.output).toBe(true);

      // The guards still refuse what they refused before.
      await expect(
        db.sql.query(`UPDATE attendance_events SET reason = 'changed' WHERE person_id = $1`, [
          who.person,
        ]),
      ).rejects.toThrow();
      await expect(db.sql.query(`DELETE FROM audit_events`)).rejects.toThrow();
      expect(await refusal(event(db.sql, who, '2026-12-09'))).toMatchObject({ code: '23514' });
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'redirections through temporary tables, a leading schema or a shadowed built-in affect the previous release and not the hardened functions',
    async () => {
      // The previous release: each redirection reaches the guard (this is the gap being closed).
      const before = await probes(await previousRelease('probe_before'));
      expect(before).toEqual({
        genuine: null,
        tempTableDate: '2026-12-09',
        tempTableForgedEvent: true,
        schemaDate: '2026-12-09',
        schemaForgedEvent: true,
        builtinToday: '1999-01-01',
      });

      const after = await probes(await current('probe_after'));
      expect(after.genuine).toBeNull();
      expect(after.tempTableDate).toBe('2026-12-08');
      expect(after.tempTableForgedEvent).toBe(false);
      expect(after.schemaDate).toBe('2026-12-08');
      expect(after.schemaForgedEvent).toBe(false);
      expect(after.builtinToday).not.toBe('1999-01-01');
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'the PostgreSQL check detects every way a pin is lost, while Prisma reports the database as up to date',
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
      const unpinned = async () => (await check(db.sql)).unpinned;
      const repin = (signature: string) =>
        db.sql.query(`ALTER FUNCTION ${signature} SET search_path = pg_catalog, public, pg_temp`);

      // 1. CREATE OR REPLACE of a pinned guard from its exact definition, minus the SET clause.
      const def = (
        await db.sql.query<{ d: string }>(
          `SELECT pg_get_functiondef('public.timed_session_guard()'::regprocedure) AS d`,
        )
      ).rows[0]!.d;
      expect(def).toContain('SET search_path TO');
      const stripped = def.replace(/^\s*SET search_path TO .*$/m, '');
      expect(stripped).not.toContain('search_path');
      await db.sql.query(stripped);
      await prismaClean();
      expect(await unpinned()).toEqual(['public.timed_session_guard()']);
      await repin('public.timed_session_guard()');
      expect(await check(db.sql)).toEqual(clean());

      // 2. RESET, a different order, a missing pg_temp, pg_temp first, an extra schema.
      for (const change of [
        'RESET search_path',
        'RESET ALL',
        'SET search_path = public, pg_catalog, pg_temp',
        'SET search_path = pg_catalog, public',
        'SET search_path = pg_temp, pg_catalog, public',
        'SET search_path = pg_catalog, public, pg_temp, fsp_extra',
        'SET search_path FROM CURRENT',
      ]) {
        await db.sql.query(`ALTER FUNCTION public.attendance_local_date(timestamptz) ${change}`);
        expect(await unpinned(), change).toEqual([
          'public.attendance_local_date(at timestamp with time zone)',
        ]);
        await repin('public.attendance_local_date(timestamptz)');
      }
      expect(await check(db.sql)).toEqual(clean());

      // 3. New functions and procedures, in public or another schema: unpinned is reported,
      //    pinned is accepted; SECURITY DEFINER is always reported for review.
      await db.sql.query(`CREATE FUNCTION public.fsp_new() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
      await db.sql.query(`CREATE SCHEMA fsp_other`);
      await db.sql.query(`CREATE PROCEDURE fsp_other.fsp_proc() LANGUAGE sql AS 'SELECT 1'`);
      await prismaClean();
      expect(await unpinned()).toEqual(['fsp_other.fsp_proc()', 'public.fsp_new()']);
      await repin('public.fsp_new()');
      await db.sql.query(
        `ALTER PROCEDURE fsp_other.fsp_proc() SET search_path = pg_catalog, public, pg_temp`,
      );
      expect(await check(db.sql)).toEqual(clean(INVENTORY + 2));
      await db.sql.query(`ALTER FUNCTION public.fsp_new() SECURITY DEFINER`);
      expect(await check(db.sql)).toMatchObject({
        unpinned_count: '0',
        security_definer_count: '1',
        security_definer: ['public.fsp_new()'],
      });
      await db.sql.query(`DROP FUNCTION public.fsp_new()`);
      await db.sql.query(`DROP SCHEMA fsp_other CASCADE`);
      expect(await check(db.sql)).toEqual(clean());

      // 4. A pinned function that also carries another setting: here a guard's bypass flag, which
      //    makes the guard accept what it must refuse. Exactly one setting, the pin, is required.
      await db.sql.query(
        `ALTER FUNCTION public.access_system_role_guard() SET "iok.allow_system_role_change" = 'on'`,
      );
      expect(await unpinned()).toEqual(['public.access_system_role_guard()']);
      await db.sql.query(
        `ALTER FUNCTION public.access_system_role_guard() RESET "iok.allow_system_role_change"`,
      );
      expect(await check(db.sql)).toEqual(clean());

      // 5. Objects a SET clause cannot pin, or that can outrank a built-in for closely matching
      //    argument types: application operators, aggregates and casts are reported.
      await db.sql.query(
        `CREATE FUNCTION public.fsp_ne(age_category, age_category) RETURNS boolean LANGUAGE sql
         SET search_path = pg_catalog, public, pg_temp AS 'SELECT false'`,
      );
      await db.sql.query(
        `CREATE OPERATOR public.<> (LEFTARG = age_category, RIGHTARG = age_category, FUNCTION = public.fsp_ne)`,
      );
      await db.sql.query(
        `CREATE AGGREGATE public.fsp_agg(int) (SFUNC = pg_catalog.int4pl, STYPE = int)`,
      );
      expect(await check(db.sql)).toMatchObject({
        application_functions: String(INVENTORY + 1),
        unpinned_count: '0',
        other_application_objects: [
          'aggregate or window function public.fsp_agg(integer)',
          'operator public.<>(age_category, age_category)',
        ],
      });
      await db.sql.query(`DROP AGGREGATE public.fsp_agg(int)`);
      await db.sql.query(`DROP OPERATOR public.<> (age_category, age_category)`);
      await db.sql.query(`DROP FUNCTION public.fsp_ne(age_category, age_category)`);
      expect(await check(db.sql)).toEqual(clean());

      // 6. A function hidden as an extension member is excluded from the list but changes the
      //    extension's function and member counts.
      await db.sql.query(
        `CREATE FUNCTION public.fsp_hidden() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      );
      await db.sql.query(`ALTER EXTENSION citext ADD FUNCTION public.fsp_hidden()`);
      expect(await check(db.sql)).toMatchObject({
        application_functions: String(INVENTORY),
        unpinned_count: '0',
        extension_members: EXTENSIONS.replace(
          '47 functions, 89 members',
          '48 functions, 90 members',
        ),
      });
      await db.sql.query(`ALTER EXTENSION citext DROP FUNCTION public.fsp_hidden()`);
      await db.sql.query(`DROP FUNCTION public.fsp_hidden()`);
      expect(await check(db.sql)).toEqual(clean());
      //    A cast hidden the same way: reported while visible, then counted as a member.
      await db.sql.query(`CREATE CAST (age_category AS int) WITH INOUT`);
      expect((await check(db.sql)).other_application_objects).toEqual([
        'cast (age_category AS integer)',
      ]);
      await db.sql.query(`ALTER EXTENSION citext ADD CAST (age_category AS int)`);
      expect(await check(db.sql)).toMatchObject({
        other_application_objects: [],
        extension_members: EXTENSIONS.replace(
          '47 functions, 89 members',
          '47 functions, 90 members',
        ),
      });
      await db.sql.query(`ALTER EXTENSION citext DROP CAST (age_category AS int)`);
      await db.sql.query(`DROP CAST (age_category AS int)`);
      expect(await check(db.sql)).toEqual(clean());

      // 7. The check does not depend on the session's search_path: with an always-true text
      //    equality in public ahead of pg_catalog, a lost pin is still reported.
      const hostile = await connect(db.url);
      try {
        await hostile.query('BEGIN');
        await hostile.query(
          `CREATE FUNCTION public.fsp_eq(text, text) RETURNS boolean LANGUAGE sql
           SET search_path = pg_catalog, public, pg_temp AS 'SELECT true'`,
        );
        await hostile.query(
          `CREATE OPERATOR public.= (LEFTARG = text, RIGHTARG = text, FUNCTION = public.fsp_eq)`,
        );
        await hostile.query(
          `CREATE OPERATOR public.<> (LEFTARG = text, RIGHTARG = text, FUNCTION = public.fsp_eq)`,
        );
        await hostile.query(`ALTER FUNCTION public.organization_today() SET search_path = public`);
        await hostile.query(`SET LOCAL search_path = public, pg_catalog`);
        const result = await check(hostile);
        expect(result.unpinned).toEqual(['public.organization_today()']);
        expect(result.other_application_objects).toEqual([
          'operator public.<>(text, text)',
          'operator public.=(text, text)',
        ]);
        await hostile.query('ROLLBACK');
      } finally {
        await hostile.end();
      }
      expect(await check(db.sql)).toEqual(clean());
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'the migration refuses to finish on a database holding an unpinned function it does not know; nothing is applied',
    async () => {
      const db = await previousRelease('drifted');
      await db.sql.query(
        `CREATE FUNCTION public.fsp_out_of_band() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      );
      const refused = await prisma(db.env, 'migrate', 'deploy');
      expect(refused.ok).toBe(false);
      expect(refused.output).toContain('42P13');
      expect(refused.output).toContain(
        'application functions without exactly the required search_path pin: public.fsp_out_of_band()',
      );
      // One transaction: none of the 116 pins was kept.
      expect((await check(db.sql)).unpinned_count).toBe(String(HARDENED + 1));
      expect(await hardeningRecord(db)).toEqual([{ failed: true }]);
      const blocked = await prisma(db.env, 'migrate', 'deploy');
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toContain('P3009');
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'the migration refuses a known function that carries another setting out of band (a guard bypass flag)',
    async () => {
      const db = await previousRelease('flagged');
      await db.sql.query(
        `ALTER FUNCTION public.access_system_role_guard() SET "iok.allow_system_role_change" = 'on'`,
      );
      const refused = await prisma(db.env, 'migrate', 'deploy');
      expect(refused.ok).toBe(false);
      expect(refused.output).toContain('42P13');
      expect(refused.output).toContain(
        'application functions without exactly the required search_path pin: public.access_system_role_guard()',
      );
      expect((await check(db.sql)).unpinned_count).toBe(String(HARDENED));
      expect(await hardeningRecord(db)).toEqual([{ failed: true }]);
    },
    MIGRATION_TIMEOUT,
  );
});
