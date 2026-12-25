import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { connect } from './support/schedule-sql.js';

const run = promisify(execFile);
const MIGRATION = '20261226120000_employee_id';
/** The migration just before employee IDs, read from the directory so later merges stay correct. */
const PREVIOUS = (() => {
  const dir = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{14}_/.test(e.name))
    .map((e) => e.name)
    .sort();
  const before = names[names.indexOf(MIGRATION) - 1];
  if (!names.includes(MIGRATION) || !before) throw new Error(`no migration before ${MIGRATION}`);
  return before;
})();
const MIGRATION_TIMEOUT = 180_000;

/**
 * Owner decisions ID-1 to ID-5 (EMPLOYEE-ID.md): the employee ID migration widens the attendance
 * number to 5-10 digits WITHOUT rewriting anything: existing numbers (live and retired), PIN
 * credentials and attendance history are preserved byte for byte, nothing is generated, and the
 * zero-stripped uniqueness index covers retired numbers too. Synthetic data, disposable databases.
 */
describe('employee ID migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  });

  async function previousRelease(): Promise<{ env: NodeJS.ProcessEnv; sql: pg.Client }> {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_empid_mig_${randomBytes(4).toString('hex')}_test`;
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
    cleanups.push(await deployMigrationsThrough(PREVIOUS, env));
    const sql = await connect(target.toString());
    cleanups.push(() => sql.end());
    return { env, sql };
  }

  async function deploy(env: NodeJS.ProcessEnv): Promise<string> {
    const { stdout, stderr } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    return `${stdout}\n${stderr}`;
  }

  /** Every identity, reservation and attendance event row, as text. */
  const fingerprint = async (sql: pg.Client) =>
    (
      await sql.query<{ f: string }>(`
        SELECT coalesce((SELECT string_agg(row_to_json(i)::text, '|' ORDER BY i.person_id)
                         FROM attendance_identities i), '') || '#' ||
               coalesce((SELECT string_agg(row_to_json(r)::text, '|' ORDER BY r.attendance_number)
                         FROM attendance_number_reservations r), '') || '#' ||
               coalesce((SELECT string_agg(row_to_json(e)::text, '|' ORDER BY e.id)
                         FROM attendance_events e), '') AS f`)
    ).rows[0]!.f;

  it(
    'preserves every existing number, PIN credential and attendance record; adds the 5-10 digit rules',
    async () => {
      const { env, sql } = await previousRelease();
      const person = randomUUID();
      const user = randomUUID();
      await sql.query(
        `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
         VALUES ($1, 'Synthetic', 'Migration', 'synthetic|migration', 'KNOWN_ADULT', now())`,
        [person],
      );
      await sql.query(
        `INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
         VALUES ($1, $2, 'Synthetic', 'ACTIVE', 'NONE', now())`,
        [user, `empid.${randomBytes(3).toString('hex')}@example.test`],
      );
      // A retired number and the live one (leading zero), with a PIN set on the identity.
      await sql.query(
        `INSERT INTO attendance_number_reservations (attendance_number, person_id, reserved_at, retired_at)
         VALUES ('04321', $1, now() - interval '2 days', now() - interval '1 day'),
                ('01234', $1, now() - interval '1 day', NULL)`,
        [person],
      );
      await sql.query(
        `INSERT INTO attendance_identities (person_id, attendance_number, pin_hash, pin_pepper_version,
           pin_version, pin_set_at, pin_set_by_id, pin_set_method)
         VALUES ($1, '01234', '$argon2id$v=19$m=19456,t=2,p=1$c3ludGhldGlj$c3ludGhldGljaGFzaA', 1, 1,
                 now(), $2, 'ADMIN_ISSUED')`,
        [person, user],
      );
      await sql.query(
        `INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
           local_date, actor_user_id, reason)
         VALUES ($1, $2, 'CLOCK_IN', 'MANUAL', now() - interval '3 hours', now(),
                 attendance_local_date(now() - interval '3 hours'), $3, 'Synthetic history')`,
        [randomUUID(), person, user],
      );
      const before = await fingerprint(sql);

      const output = await deploy(env);
      expect(output).toContain(MIGRATION);
      expect(await fingerprint(sql)).toBe(before);
      const types = await sql.query<{ t: string; c: string }>(
        `SELECT table_name AS t, format_type(a.atttypid, a.atttypmod) AS c
         FROM information_schema.columns ic
         JOIN pg_attribute a ON a.attrelid = (quote_ident(ic.table_name))::regclass
                            AND a.attname = ic.column_name
         WHERE ic.table_schema = 'public' AND ic.column_name = 'attendance_number' ORDER BY 1`,
      );
      expect(types.rows).toEqual([
        { t: 'attendance_identities', c: 'character varying(10)' },
        { t: 'attendance_number_reservations', c: 'character varying(10)' },
      ]);
      // The invariant view was recreated and still reports nothing for consistent data.
      expect(
        (
          await sql.query(`SELECT * FROM attendance_invariant_violations WHERE entity_id = $1`, [
            person,
          ])
        ).rows,
      ).toEqual([]);
      // New rules: 5-10 digits; no zero-equivalent of a live OR retired number.
      const other = randomUUID();
      await sql.query(
        `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
         VALUES ($1, 'Synthetic', 'Other', 'synthetic|other', 'KNOWN_ADULT', now())`,
        [other],
      );
      for (const clash of ['1234', '004321', '0001234']) {
        await expect(
          sql.query(
            `INSERT INTO attendance_number_reservations (attendance_number, person_id) VALUES ($1, $2)`,
            [clash, other],
          ),
        ).rejects.toThrow(clash === '1234' ? /check/ : /zero_key/);
      }
      for (const bad of ['12345678901', '12a45']) {
        await expect(
          sql.query(
            `INSERT INTO attendance_number_reservations (attendance_number, person_id) VALUES ($1, $2)`,
            [bad, other],
          ),
        ).rejects.toThrow();
      }
      // No all-zero ID, on either table (Owner decision 2026-12-25), at any length.
      for (const zero of ['00000', '0000000', '0000000000']) {
        await expect(
          sql.query(
            `INSERT INTO attendance_number_reservations (attendance_number, person_id) VALUES ($1, $2)`,
            [zero, other],
          ),
        ).rejects.toThrow(/attendance_number_reservations_not_all_zero_check/);
        // (The identity's own trigger refuses first, since no such reservation can exist.)
        await expect(
          sql.query(
            `INSERT INTO attendance_identities (person_id, attendance_number) VALUES ($1, $2)`,
            [other, zero],
          ),
        ).rejects.toThrow();
      }
      // Both tables carry the CHECK itself.
      expect(
        (
          await sql.query<{ t: string; d: string }>(
            `SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d FROM pg_constraint
             WHERE conname LIKE '%not_all_zero_check' ORDER BY 1`,
          )
        ).rows,
      ).toEqual([
        {
          t: 'attendance_identities',
          d: "CHECK ((ltrim((attendance_number)::text, '0'::text) <> ''::text))",
        },
        {
          t: 'attendance_number_reservations',
          d: "CHECK ((ltrim((attendance_number)::text, '0'::text) <> ''::text))",
        },
      ]);
      // Leading zeros that are otherwise valid stay allowed.
      await sql.query(
        `INSERT INTO attendance_number_reservations (attendance_number, person_id) VALUES ('0012345678', $1)`,
        [other],
      );
      // Reservations stay permanent.
      await expect(
        sql.query(`DELETE FROM attendance_number_reservations WHERE attendance_number = '04321'`),
      ).rejects.toThrow();
      // A repeated deploy is a no-op.
      expect(await deploy(env)).toContain('No pending migrations to apply');
    },
    MIGRATION_TIMEOUT,
  );

  it(
    'refuses loudly, changing nothing, when an existing number is all zeros (never rewrites it)',
    async () => {
      const { env, sql } = await previousRelease();
      const person = randomUUID();
      await sql.query(
        `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
         VALUES ($1, 'Synthetic', 'Zero', 'synthetic|zero', 'KNOWN_ADULT', now())`,
        [person],
      );
      await sql.query(
        `INSERT INTO attendance_number_reservations (attendance_number, person_id) VALUES ('00000', $1)`,
        [person],
      );
      await sql.query(
        `INSERT INTO attendance_identities (person_id, attendance_number) VALUES ($1, '00000')`,
        [person],
      );
      const before = await fingerprint(sql);
      await expect(deploy(env)).rejects.toThrow(/2 existing attendance number\(s\) are all zeros/);
      expect(await fingerprint(sql)).toBe(before);
      const type = await sql.query<{ c: string }>(
        `SELECT format_type(atttypid, atttypmod) AS c FROM pg_attribute
         WHERE attrelid = 'attendance_identities'::regclass AND attname = 'attendance_number'`,
      );
      expect(type.rows).toEqual([{ c: 'character(5)' }]);
    },
    MIGRATION_TIMEOUT,
  );
});
