import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import type { AppConfig } from '../src/config/app-config.js';
import { PrismaDatabaseProbe } from '../src/health/database-probe.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { TEST_ENV } from './helpers.js';
import {
  createTestRole,
  roleScript,
  runtimeNarrowingScript,
  type TestRole,
} from './support/database-roles.js';

const run = promisify(execFile);
const MIGRATION = '20261225120000_guard_flag_hardening';
const SYSTEM_FLAG = 'iok.allow_system_role_change';
const SETTINGS_FLAG = 'iok.allow_organization_settings_change';
const OWNER_ONLY = /honoured only for the migration owner/;

/**
 * TF3 / B13-5 Owner decisions of 2026-12-25 (SECURITY-OPERATIONS.md "Database roles"):
 * R-TF3-1 option B (migration 20261225120000_guard_flag_hardening): the migration-only guard
 * flags count only for the migration owner; R-TF3-2: no temporary tables; and the owner-run
 * runtime narrowing of the release's migration job; N8 (no CONNECT for PUBLIC), the S4 isolation pin
 * with the detection and recovery of its residuals, and the owner login window check. One disposable `…_test` database, first in the
 * default single-role layout (one role migrates and owns everything, as in development, tests and
 * CI), then in the production layout: prisma/roles/database-roles.sql applied by a superuser with
 * two disposable login roles standing in for `iok_owner` and `iok_app`. Synthetic data only.
 */
describe('migration-only guard flags and database roles (PostgreSQL)', () => {
  const token = randomBytes(4).toString('hex');
  const name = `iok_mfo_${token}_test`;
  const adminBase = new URL(process.env.TEST_DB_ADMIN_URL ?? process.env.DATABASE_URL ?? '');
  const adminUrl = new URL(adminBase);
  adminUrl.pathname = `/${name}`;
  const opened: pg.Client[] = [];
  let maintenance: pg.Client;
  let admin: pg.Client;
  let owner: TestRole;
  let app: TestRole;
  let asOwner: pg.Client;
  let asApp: pg.Client;
  let systemRoleId: string;
  let customRoleId: string;

  async function open(url: URL): Promise<pg.Client> {
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    opened.push(client);
    return client;
  }

  /** Run statements in a transaction that is always rolled back; returns the error, if any. */
  async function attempt(client: pg.Client, ...statements: string[]) {
    await client.query('BEGIN');
    try {
      for (const statement of statements) await client.query(statement);
      return undefined;
    } catch (error) {
      return error as pg.DatabaseError;
    } finally {
      await client.query('ROLLBACK');
    }
  }
  const flag = (setting: string) => `SELECT set_config('${setting}', 'on', true)`;

  async function state(client: pg.Client) {
    const { rows } = await client.query<{ s: string }>(`
      SELECT concat_ws('|',
        (SELECT string_agg(key || ':' || coalesce(description, '') || ':' || updated_at, ',' ORDER BY key) FROM roles WHERE kind = 'SYSTEM'),
        (SELECT count(*) FROM role_permissions),
        (SELECT string_agg(timezone || ':' || legal_name, ',') FROM organizations),
        (SELECT string_agg(status || ':' || legal_name, ',') FROM legal_employers),
        (SELECT count(*) FROM legal_employers)) AS s`);
    return rows[0]!.s;
  }

  beforeAll(async () => {
    assertSafeTestDatabase({ ...process.env, DATABASE_URL: adminUrl.toString() });
    maintenance = await open(adminBase);
    const { rows } = await maintenance.query<{ rolsuper: boolean }>(
      'SELECT rolsuper FROM pg_roles WHERE rolname = current_user',
    );
    if (!rows[0]?.rolsuper) {
      throw new Error('this spec needs a superuser (TEST_DB_ADMIN_URL, or DATABASE_URL in CI)');
    }
    await maintenance.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
    // Default single-role layout: the administrator migrates and owns every object.
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: { ...process.env, ...TEST_ENV, DATABASE_URL: adminUrl.toString() },
      cwd: process.cwd(),
    });
    admin = await open(adminUrl);
    owner = await createTestRole(maintenance, `iok_mfo_${token}_owner`, adminBase);
    app = await createTestRole(maintenance, `iok_mfo_${token}_app`, adminBase);
    systemRoleId = (await admin.query<{ id: string }>(`SELECT id FROM roles WHERE key = 'ADMIN'`))
      .rows[0]!.id;
  }, 240_000);

  afterAll(async () => {
    for (const client of opened.reverse()) await client.end().catch(() => undefined);
    if (!maintenance) return;
    const drop = await open(adminBase);
    for (let i = 0; i < 60; i += 1) {
      try {
        await drop.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`);
        break;
      } catch (error) {
        if (!String(error).includes('42501') || i === 59) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    for (const role of [app, owner]) {
      if (role) await drop.query(`DROP ROLE IF EXISTS ${pg.escapeIdentifier(role.name)}`);
    }
    await drop.end();
  }, 60_000);

  it('applies the migration with both guards pinned', async () => {
    const { rows } = await admin.query<{ proname: string; proconfig: string[]; src: boolean }>(`
      SELECT p.proname, p.proconfig, p.prosrc LIKE '%pg_has_role(SESSION_USER, table_owner, ''MEMBER'')%' AS src
        FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('access_system_role_guard', 'organization_identity_guard')
       ORDER BY 1`);
    expect(rows).toEqual([
      {
        proname: 'access_system_role_guard',
        proconfig: ['search_path=pg_catalog, public, pg_temp'],
        src: true,
      },
      {
        proname: 'organization_identity_guard',
        proconfig: ['search_path=pg_catalog, public, pg_temp'],
        src: true,
      },
    ]);
    const applied = await admin.query(
      `SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL`,
      [MIGRATION],
    );
    expect(applied.rowCount).toBe(1);
  });

  describe('default single-role layout (unchanged behaviour)', () => {
    it('lets the owning role use both migration flags and refuses without them', async () => {
      const before = await state(admin);
      expect(
        await attempt(
          admin,
          flag(SYSTEM_FLAG),
          `UPDATE roles SET description = 'synthetic' WHERE kind = 'SYSTEM'`,
          `DELETE FROM role_permissions WHERE role_id = '${systemRoleId}' AND permission_key = 'roles.read'`,
          flag(SETTINGS_FLAG),
          `UPDATE organizations SET timezone = 'Europe/London'`,
          `UPDATE legal_employers SET status = 'INACTIVE'`,
        ),
      ).toBeUndefined();
      expect(
        (await attempt(admin, `UPDATE roles SET description = 'x' WHERE kind = 'SYSTEM'`))?.message,
      ).toMatch(/can only be changed by a migration/);
      expect(
        (await attempt(admin, `UPDATE organizations SET timezone = 'Europe/London'`))?.message,
      ).toMatch(/reviewed migration/);
      expect(await state(admin)).toBe(before);
    });
  });

  describe('production layout (database-roles.sql applied)', () => {
    beforeAll(async () => {
      await admin.query(await roleScript(owner.name, app.name));
      asOwner = await owner.connect(name);
      asApp = await app.connect(name);
      opened.push(asOwner, asApp);
      customRoleId = (
        await asApp.query<{ id: string }>(
          `INSERT INTO roles (id, name, kind, grantable_scopes, updated_at)
           VALUES (gen_random_uuid(), 'Synthetic custom ${token}', 'CUSTOM', '{ORGANIZATION}', now())
           RETURNING id`,
        )
      ).rows[0]!.id;
    }, 60_000);

    it('refuses the built-in role flag for the runtime role and changes nothing', async () => {
      const before = await state(admin);
      const statements = [
        `UPDATE roles SET description = 'tampered' WHERE id = '${systemRoleId}'`,
        `INSERT INTO role_permissions (role_id, permission_key) VALUES ('${systemRoleId}', 'audit.read')`,
        `DELETE FROM role_permissions WHERE role_id = '${systemRoleId}' AND permission_key = 'roles.read'`,
      ];
      for (const statement of statements) {
        const error = await attempt(asApp, flag(SYSTEM_FLAG), statement);
        expect(error?.code, statement).toBe('42501');
        expect(error?.message).toMatch(/can only be changed by a migration/);
        expect(error?.detail).toMatch(OWNER_ONLY);
      }
      // A session-level SET (not only set_config in the transaction) is refused the same way.
      const error = await attempt(asApp, `SET ${SYSTEM_FLAG} = 'on'`, statements[0]!);
      expect(error?.detail).toMatch(OWNER_ONLY);
      await asApp.query(`RESET ${SYSTEM_FLAG}`);
      expect(await state(admin)).toBe(before);
    });

    it('refuses the organization settings flag for the runtime role and changes nothing', async () => {
      const before = await state(admin);
      const statements = [
        `UPDATE organizations SET timezone = 'Europe/London'`,
        `UPDATE legal_employers SET status = 'INACTIVE'`,
        `INSERT INTO legal_employers (id, legal_name) VALUES (gen_random_uuid(), 'Synthetic Second Employer')`,
        `DELETE FROM legal_employers`,
      ];
      for (const statement of statements) {
        const error = await attempt(asApp, flag(SETTINGS_FLAG), statement);
        expect(error?.code, statement).toBe('42501');
        expect(error?.message).toMatch(/reviewed migration/);
        expect(error?.detail).toMatch(OWNER_ONLY);
      }
      expect(await state(admin)).toBe(before);
    });

    it('lets the migration owner use both flags, and only with them', async () => {
      expect(
        await attempt(
          asOwner,
          flag(SYSTEM_FLAG),
          `UPDATE roles SET description = 'synthetic' WHERE id = '${systemRoleId}'`,
          `INSERT INTO role_permissions (role_id, permission_key) VALUES ('${systemRoleId}', 'audit.read')
             ON CONFLICT DO NOTHING`,
          flag(SETTINGS_FLAG),
          `UPDATE organizations SET timezone = 'Europe/London'`,
          `UPDATE legal_employers SET status = 'INACTIVE'`,
        ),
      ).toBeUndefined();
      const refused = await attempt(
        asOwner,
        `UPDATE roles SET description = 'synthetic' WHERE id = '${systemRoleId}'`,
      );
      expect(refused?.message).toMatch(/can only be changed by a migration/);
      expect(refused?.detail ?? '').toBe('');
    });

    it('judges the acting role, not only the login: SET ROLE to the runtime role is refused', async () => {
      const appRole = pg.escapeIdentifier(app.name);
      const ownerRole = pg.escapeIdentifier(owner.name);
      const asRuntime = await attempt(
        admin,
        `SET LOCAL ROLE ${appRole}`,
        flag(SYSTEM_FLAG),
        `UPDATE roles SET description = 'x' WHERE id = '${systemRoleId}'`,
      );
      expect(asRuntime?.detail).toMatch(OWNER_ONLY);
      expect(
        await attempt(
          admin,
          `SET LOCAL ROLE ${ownerRole}`,
          flag(SYSTEM_FLAG),
          `UPDATE roles SET description = 'x' WHERE id = '${systemRoleId}'`,
        ),
      ).toBeUndefined();
    });

    it('keeps the flags the API sets at runtime working for the runtime role', async () => {
      expect(
        await attempt(
          asApp,
          `SELECT set_config('iok.allow_legal_identity_change', 'on', true)`,
          `UPDATE organizations SET legal_name = 'Synthetic Renamed Foundation'`,
          `UPDATE legal_employers SET legal_name = 'Synthetic Renamed Foundation'`,
        ),
      ).toBeUndefined();
      const person = `INSERT INTO persons (id, legal_given_names, name_key, age_category, updated_at)
        VALUES ('00000000-0000-4000-8000-${token}0000', 'Synthetic', 'synthetic ${token}', 'UNKNOWN', now())`;
      const reclassify = `UPDATE persons SET age_category = 'KNOWN_ADULT' WHERE id = '00000000-0000-4000-8000-${token}0000'`;
      expect(
        await attempt(
          asApp,
          person,
          `SELECT set_config('iok.allow_age_reclassification', 'on', true)`,
          reclassify,
        ),
      ).toBeUndefined();
      expect((await attempt(asApp, person, reclassify))?.message).toMatch(/age reclassification/);
      // The custom role created as the runtime role stays changeable without any flag.
      expect(
        await attempt(asApp, `UPDATE roles SET description = 'ok' WHERE id = '${customRoleId}'`),
      ).toBeUndefined();
    });

    describe("flags set by the database's own triggers", () => {
      const id = (n: number) => `30000000-0000-4000-8000-${token}${String(n).padStart(4, '0')}`;
      const history = `SELECT count(*)::int AS n FROM assignment_context_history WHERE assignment_id = '${id(6)}'`;
      const forgedInsert = `INSERT INTO assignment_context_history (assignment_id, person_id, position_id, program_id, valid_from, reliable, provenance)
        VALUES ('${id(6)}', '${id(1)}', '${id(2)}', '${id(3)}', now() + interval '1 day', true, 'RECONSTRUCTED')`;
      const forgedClose = `UPDATE assignment_context_history SET valid_to = now() WHERE assignment_id = '${id(6)}' AND valid_to IS NULL`;
      const forgedInvalidation = `UPDATE attendance_approvals SET status = 'PENDING', derivation_hash = NULL, derivation_version = NULL,
          decided_by_id = NULL, decided_at = NULL, last_action = 'INVALIDATED', last_actor_id = NULL,
          last_cause = 'DERIVATION_CHANGED', version = version + 1 WHERE id = '${id(9)}'`;

      beforeAll(async () => {
        // An assignment created through the normal triggers (its history row comes from
        // assignment_context_created), then an approved assignment-day for it. The day and the
        // approval are synthetic rows written with triggers off (administrator, replica mode):
        // only their invalidation is under test here.
        await admin.query(`BEGIN;
          INSERT INTO persons (id, legal_given_names, name_key, age_category, updated_at)
            VALUES ('${id(1)}', 'Synthetic', 'synthetic ${token}', 'KNOWN_ADULT', now());
          INSERT INTO positions (id, title, updated_at) VALUES ('${id(2)}', 'Synthetic Teacher ${token}', now());
          INSERT INTO programs (id, name, updated_at)
            VALUES ('${id(3)}', 'Synthetic Program A ${token}', now()), ('${id(4)}', 'Synthetic Program B ${token}', now());
          INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at)
            SELECT '${id(5)}', '${id(1)}', 'EMPLOYMENT', id, DATE '2026-01-01', now() FROM legal_employers;
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
            VALUES ('${id(6)}', '${id(5)}', '${id(1)}', '${id(2)}', '${id(3)}', DATE '2026-01-01', now());
          COMMIT;`);
        await admin.query(`BEGIN; SET LOCAL session_replication_role = replica;
          INSERT INTO attendance_day_assignments (person_id, local_date, assignment_id, derivation_state,
              derivation_version, derivation_hash, attributed_ms, attributed_scheduled_ms, paid_break_ms,
              unpaid_break_ms, presence_expected_count, presence_confirmed_count, presence_flagged_count, derived_at)
            VALUES ('${id(1)}', DATE '2027-01-04', '${id(6)}', 'FULL', 1, decode(repeat('01', 32), 'hex'), 0, 0, 0, 0, 0, 0, 0, now());
          INSERT INTO attendance_approvals (id, person_id, local_date, assignment_id, status, derivation_hash,
              derivation_version, decided_by_id, decided_at, last_action, last_actor_id, last_changed_at, version)
            VALUES ('${id(9)}', '${id(1)}', DATE '2027-01-04', '${id(6)}', 'APPROVED', decode(repeat('01', 32), 'hex'),
              1, '${id(8)}', now(), 'APPROVED', '${id(8)}', now(), 1);
          COMMIT;`);
      }, 60_000);

      it('refuses forged assignment-context history writes by the runtime role, with the writer flag', async () => {
        const before = (await admin.query<{ n: number }>(history)).rows[0]!.n;
        expect(before).toBe(1);
        const flag = `SELECT set_config('iok.assignment_context_writer', 'on', true)`;
        expect((await attempt(asApp, flag, forgedInsert))?.message).toMatch(
          /written only by assignment changes/,
        );
        expect((await attempt(asApp, flag, forgedClose))?.message).toMatch(
          /only assignment changes close the current interval/,
        );
        expect(
          (await attempt(asApp, `SET iok.assignment_context_writer = 'on'`, forgedInsert))?.message,
        ).toMatch(/written only by assignment changes/);
        await asApp.query('RESET iok.assignment_context_writer');
        expect((await admin.query<{ n: number }>(history)).rows[0]!.n).toBe(before);
      });

      it('keeps the trigger-written history working for the runtime role', async () => {
        await asApp.query('BEGIN');
        try {
          await asApp.query(`UPDATE assignments SET program_id = '${id(4)}' WHERE id = '${id(6)}'`);
          const { rows } = await asApp.query<{ n: number }>(history);
          expect(rows[0]!.n).toBe(2);
        } finally {
          await asApp.query('ROLLBACK');
        }
      });

      it('lets the migration owner write history directly with the flag (migrations do)', async () => {
        const error = await attempt(
          asOwner,
          `SELECT set_config('iok.assignment_context_writer', 'on', true)`,
          forgedClose,
        );
        expect(error).toBeUndefined();
        const refused = await attempt(asOwner, forgedClose);
        expect(refused?.message).toMatch(/only assignment changes close the current interval/);
      });

      it('refuses a forged approval invalidation by the runtime role, with the transaction token', async () => {
        const error = await attempt(
          asApp,
          `SELECT set_config('iok.attendance_approval_invalidation', pg_current_xact_id()::text, true)`,
          forgedInvalidation,
        );
        expect(error?.message).toMatch(/approvals are invalidated only by the database/);
        const { rows } = await admin.query(
          `SELECT status, version FROM attendance_approvals WHERE id = '${id(9)}'`,
        );
        expect(rows).toEqual([{ status: 'APPROVED', version: 1 }]);
      });

      it('keeps the database invalidation working for the runtime role (derivation change)', async () => {
        await asApp.query('BEGIN');
        try {
          await asApp.query(`SELECT set_config('iok.attendance_derivation', 'on', true)`);
          await asApp.query(
            `UPDATE attendance_day_assignments SET derivation_hash = decode(repeat('02', 32), 'hex')
              WHERE person_id = '${id(1)}' AND assignment_id = '${id(6)}'`,
          );
          const { rows } = await asApp.query(
            `SELECT status, last_action, version FROM attendance_approvals WHERE id = '${id(9)}'`,
          );
          expect(rows).toEqual([{ status: 'PENDING', last_action: 'INVALIDATED', version: 2 }]);
        } finally {
          await asApp.query('ROLLBACK');
        }
      });

      it('rests on a schema where only the four writer triggers write these tables', async () => {
        const { rows } = await admin.query<{ k: string; v: string }>(`
          SELECT 'writer' AS k, p.proname::text AS v FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace
             AND (p.prosrc ~* '(insert\\s+into|update|delete\\s+from)\\s+"?assignment_context_history\\M'
                  OR p.prosrc ~* '(insert\\s+into|update|delete\\s+from)\\s+"?attendance_approvals\\M')
          UNION ALL
          SELECT 'writer-kind', p.proname || ':' || format_type(p.prorettype, NULL) FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace
             AND p.proname IN ('assignment_context_created', 'assignment_context_transition',
                               'attendance_approval_derivation_invalidation', 'attendance_approval_exception_invalidation')
          UNION ALL
          SELECT 'dynamic-sql-trigger', p.proname FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype = 'trigger'::regtype
             AND p.prosrc ~* '\\mEXECUTE\\M'
          UNION ALL
          SELECT 'cascading-fk', conname FROM pg_constraint
           WHERE contype = 'f' AND conrelid IN ('assignment_context_history'::regclass, 'attendance_approvals'::regclass)
             AND (confupdtype NOT IN ('a', 'r') OR confdeltype NOT IN ('a', 'r'))
          UNION ALL
          SELECT 'rule', r.rulename FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
           WHERE c.relnamespace = 'public'::regnamespace AND r.rulename <> '_RETURN'
          ORDER BY 1, 2`);
        expect(rows).toEqual([
          { k: 'writer', v: 'assignment_context_created' },
          { k: 'writer', v: 'assignment_context_transition' },
          { k: 'writer', v: 'attendance_approval_derivation_invalidation' },
          { k: 'writer', v: 'attendance_approval_exception_invalidation' },
          { k: 'writer-kind', v: 'assignment_context_created:trigger' },
          { k: 'writer-kind', v: 'assignment_context_transition:trigger' },
          { k: 'writer-kind', v: 'attendance_approval_derivation_invalidation:trigger' },
          { k: 'writer-kind', v: 'attendance_approval_exception_invalidation:trigger' },
        ]);
      });
    });

    it('refuses temporary tables to both roles (R-TF3-2)', async () => {
      for (const client of [asApp, asOwner]) {
        const error = await attempt(client, 'CREATE TEMP TABLE iok_probe (x int)');
        expect(error?.code).toBe('42501');
        expect(error?.message).toMatch(/permission denied to create temporary tables/);
      }
    });

    it('narrows the migration history and the audit log as the owner, without role names', async () => {
      const acl = async () =>
        (
          await admin.query<{ relname: string; app: string[] | null; public: string[] | null }>(
            `SELECT c.relname,
                    (SELECT array_agg(a.privilege_type ORDER BY a.privilege_type) FROM aclexplode(c.relacl) a
                      WHERE a.grantee = $1::regrole) AS app,
                    (SELECT array_agg(a.privilege_type ORDER BY a.privilege_type) FROM aclexplode(c.relacl) a
                      WHERE a.grantee = 0) AS public
               FROM pg_class c WHERE c.relname IN ('_prisma_migrations', 'audit_events') ORDER BY 1`,
            [app.name],
          )
        ).rows;
      const narrowed = [
        { relname: '_prisma_migrations', app: null, public: null },
        { relname: 'audit_events', app: ['INSERT', 'SELECT'], public: null },
      ];
      expect(await acl()).toEqual(narrowed);
      // What the owner's default privileges would give a newly created table, plus PUBLIC and a
      // column grant.
      const appRole = pg.escapeIdentifier(app.name);
      await asOwner.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON _prisma_migrations TO ${appRole}`,
      );
      await asOwner.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON audit_events TO ${appRole}, PUBLIC`,
      );
      await asOwner.query(`GRANT UPDATE (reason) ON audit_events TO ${appRole}`);
      await asOwner.query(await runtimeNarrowingScript());
      expect(await acl()).toEqual([
        narrowed[0],
        { relname: 'audit_events', app: ['INSERT', 'SELECT'], public: ['INSERT', 'SELECT'] },
      ]);
      const columns = await admin.query(
        `SELECT 1 FROM pg_attribute WHERE attrelid = 'audit_events'::regclass AND attacl IS NOT NULL`,
      );
      expect(columns.rowCount).toBe(0);
      expect((await attempt(asApp, 'SELECT count(*) FROM _prisma_migrations'))?.message).toMatch(
        /permission denied for table _prisma_migrations/,
      );
      expect((await attempt(asApp, 'DELETE FROM audit_events'))?.message).toMatch(
        /permission denied for table audit_events/,
      );
      await asOwner.query('REVOKE ALL ON audit_events FROM PUBLIC');
      // Idempotent; the administrator's script converges to the same state.
      await asOwner.query(await runtimeNarrowingScript());
      await admin.query(await roleScript(owner.name, app.name));
      expect(await acl()).toEqual(narrowed);
    });

    it('refuses to widen a table that a later migration narrowed', async () => {
      const appRole = pg.escapeIdentifier(app.name);
      await asOwner.query(`REVOKE UPDATE, DELETE ON attendance_events FROM ${appRole}`);
      await expect(admin.query(await roleScript(owner.name, app.name))).rejects.toThrow(
        /holds only \{INSERT,SELECT\} on public\.attendance_events/,
      );
      await admin.query('ROLLBACK');
      const { rows } = await admin.query<{ update: boolean }>(
        `SELECT has_table_privilege($1, 'attendance_events', 'UPDATE') AS update`,
        [app.name],
      );
      expect(rows[0]!.update).toBe(false);
      await asOwner.query(`GRANT UPDATE, DELETE ON attendance_events TO ${appRole}`);
      await admin.query(await roleScript(owner.name, app.name));
    });

    it('creates missing roles without a password (owner NOLOGIN, runtime LOGIN), and converges on a re-run', async () => {
      const scratch = `iok_mfo_${token}_new_test`;
      const created = [`iok_mfo_${token}_cown`, `iok_mfo_${token}_capp`] as const;
      const url = new URL(adminBase);
      url.pathname = `/${scratch}`;
      assertSafeTestDatabase({ ...process.env, DATABASE_URL: url.toString() });
      await maintenance.query(`CREATE DATABASE ${pg.escapeIdentifier(scratch)}`);
      try {
        const empty = await open(url);
        // As in production: outside a release window (R-TF3-3).
        await empty.query(await roleScript(...created, 'closed'));
        await empty.query(await roleScript(...created, 'closed'));
        const { rows } = await empty.query(
          `SELECT rolname, rolcanlogin, rolpassword IS NULL AS no_password, rolinherit, rolsuper
             FROM pg_authid WHERE rolname = ANY ($1) ORDER BY rolname`,
          [created],
        );
        expect(rows).toEqual([
          {
            rolname: created[1],
            rolcanlogin: true,
            no_password: true,
            rolinherit: false,
            rolsuper: false,
          },
          {
            rolname: created[0],
            rolcanlogin: false,
            no_password: true,
            rolinherit: true,
            rolsuper: false,
          },
        ]);
        await empty.end();
      } finally {
        await maintenance.query(
          `DROP DATABASE IF EXISTS ${pg.escapeIdentifier(scratch)} WITH (FORCE)`,
        );
        for (const role of created) {
          await maintenance.query(`DROP ROLE IF EXISTS ${pg.escapeIdentifier(role)}`);
        }
      }
    });

    it('refuses a role that is a member of the owner role (it would pass the owner check)', async () => {
      const member = `iok_mfo_${token}_member`;
      await maintenance.query(`CREATE ROLE ${pg.escapeIdentifier(member)} NOLOGIN`);
      try {
        await maintenance.query(
          `GRANT ${pg.escapeIdentifier(owner.name)} TO ${pg.escapeIdentifier(member)}`,
        );
        await expect(admin.query(await roleScript(owner.name, app.name))).rejects.toThrow(
          new RegExp(`role ${member} is a member of role ${owner.name}`),
        );
        await admin.query('ROLLBACK');
      } finally {
        await maintenance.query(`DROP ROLE ${pg.escapeIdentifier(member)}`);
      }
    });

    describe('Owner decisions of 2026-12-25: N8, S4 and the owner login window (R-TF3-3)', () => {
      const apiConfig = (url: string) =>
        ({ database: { url, healthTimeoutMs: 5000 } }) as unknown as AppConfig;

      it('revokes CONNECT from PUBLIC (N8) and keeps the explicit grants of both roles', async () => {
        const { rows } = await admin.query<{
          public_connect: boolean;
          owner: boolean;
          app: boolean;
        }>(
          `SELECT EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) a
                           WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'CONNECT') AS public_connect,
                  has_database_privilege($1, current_database(), 'CONNECT') AS owner,
                  has_database_privilege($2, current_database(), 'CONNECT') AS app`,
          [owner.name, app.name],
        );
        expect(rows).toEqual([{ public_connect: false, owner: true, app: true }]);
        const other = await createTestRole(maintenance, `iok_mfo_${token}_other`, adminBase);
        try {
          const refused = await other.connect(name).then(
            () => undefined,
            (error: unknown) => error as pg.DatabaseError,
          );
          expect(refused?.code).toBe('42501');
          expect(refused?.message).toMatch(/permission denied for database/);
          // Both roles still open new connections; the API's own client works.
          for (const role of [owner, app]) {
            const client = await role.connect(name);
            await client.end();
          }
          const prisma = new PrismaService(apiConfig(app.url(name)));
          try {
            expect(await new PrismaDatabaseProbe(prisma, apiConfig('')).isReachable()).toBe(true);
          } finally {
            await prisma.$disconnect();
          }
        } finally {
          await maintenance.query(`DROP ROLE ${pg.escapeIdentifier(other.name)}`);
        }
      });

      it('refuses an owner role that can sign in when run outside a release window', async () => {
        await expect(admin.query(await roleScript(owner.name, app.name, 'closed'))).rejects.toThrow(
          new RegExp(`${owner.name} can log in or has a password outside a release window`),
        );
        await admin.query('ROLLBACK');
      });

      it('pins READ COMMITTED for the API against a preset made with the runtime credential (S4)', async () => {
        const appRole = pg.escapeIdentifier(app.name);
        // Any PostgreSQL role can preset its own ordinary settings.
        await asApp.query(
          `ALTER ROLE ${appRole} SET default_transaction_isolation = 'serializable'`,
        );
        try {
          const plain = await app.connect(name); // control: a client without the API's pin
          expect((await plain.query('SHOW default_transaction_isolation')).rows).toEqual([
            { default_transaction_isolation: 'serializable' },
          ]);
          await plain.end();
          const prisma = new PrismaService(apiConfig(app.url(name)));
          try {
            const inside = await prisma.$transaction(
              (tx) => tx.$queryRaw<{ transaction_isolation: string }[]>`SHOW transaction_isolation`,
            );
            expect(inside).toEqual([{ transaction_isolation: 'read committed' }]);
          } finally {
            await prisma.$disconnect();
          }
          // Detection: the role script (D-14) refuses the preset.
          await expect(admin.query(await roleScript(owner.name, app.name))).rejects.toThrow(
            new RegExp(
              `a preset setting \\(default_transaction_isolation\\) applies to ${app.name}`,
            ),
          );
          await admin.query('ROLLBACK');
        } finally {
          // Recovery: the administrator removes the preset.
          await maintenance.query(`ALTER ROLE ${appRole} RESET ALL`);
        }
        await admin.query(await roleScript(owner.name, app.name));
      });

      it('detects a password changed with the runtime credential (readiness fails) and recovers by an administrator reset (S4 residual)', async () => {
        const appRole = pg.escapeIdentifier(app.name);
        const before = new PrismaService(apiConfig(app.url(name)));
        const probe = new PrismaDatabaseProbe(before, apiConfig(''));
        try {
          expect(await probe.isReachable()).toBe(true);
          await asApp.query(
            `ALTER ROLE ${appRole} PASSWORD ${pg.escapeLiteral(randomBytes(24).toString('hex'))}`,
          );
          // Open connections survive a password change; new ones (pool turnover, restart) fail.
          await before.$disconnect();
          expect(await probe.isReachable()).toBe(false);
        } finally {
          await before.$disconnect();
        }
        await app.resetPassword(maintenance);
        const after = new PrismaService(apiConfig(app.url(name)));
        try {
          expect(await new PrismaDatabaseProbe(after, apiConfig('')).isReachable()).toBe(true);
        } finally {
          await after.$disconnect();
        }
      });
    });
  });
});
