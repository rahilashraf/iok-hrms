import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { TEST_ENV } from './helpers.js';
import { connect } from './support/schedule-sql.js';
import { errorText, psqlOutput, runStatements, splitSql } from './support/sql-script.js';

const run = promisify(execFile);
const DIR = 'test/fixtures/attendance-replacement';
const FIXTURE = splitSql(readFileSync(`${DIR}/fixture.sql`, 'utf8'));
const FIXTURE_D3 = splitSql(readFileSync(`${DIR}/fixture-d3.sql`, 'utf8'));
/** The attack replay's check (design §11): only the invariant view's T2, T4 and T5 rows. */
const VIEW_CHECK = `SELECT string_agg(invariant || ':' || detail, '; ') FROM attendance_invariant_violations
  WHERE invariant IN ('T2', 'T4', 'T5')`;
const STATE_AUDIT = readFileSync(`${DIR}/state-audit.sql`, 'utf8');
/** A post-query expectation meaning "the fingerprint of the untouched fixture". */
const TEMPLATE = '@@TEMPLATE@@';

interface Case {
  readonly suite: 'scenarios' | 'sp' | 'rf' | 'd16' | 'attacks';
  readonly id: string;
  readonly title: string;
  readonly expect: 'COMMIT' | 'REFUSE';
  /** A regular expression the refusal must match (any refusal when absent). */
  readonly error?: string;
  readonly statements: string[];
  readonly post?: string[];
  readonly postExpected?: string;
}
interface ConcurrencyCase {
  readonly id: string;
  readonly title: string;
  readonly setup: string[];
  readonly x: string[];
  readonly y: string[];
  /** `ok`, or a regular expression the refusal must match ('' = any refusal). */
  readonly xExpect: string;
  readonly yExpect: string;
  readonly xEnd: 'COMMIT' | 'ROLLBACK';
  readonly post?: string[];
  readonly postExpected?: string;
}
const { cases, concurrency } = JSON.parse(readFileSync(`${DIR}/cases.json`, 'utf8')) as {
  cases: Case[];
  concurrency: ConcurrencyCase[];
};

const SUITES: Record<Case['suite'], string> = {
  scenarios: 'B-19, D-15, D-18, N7-6, transaction-bound markers and direct SQL bypasses',
  sp: 'savepoint and subtransaction bypasses',
  rf: 'review fixes F1–F4 and account-link history',
  d16: 'D-16: no MANUAL clock or break evidence by the Person’s own account',
  attacks: 'replay of the design-review attacks N1–N8 with the valid paths',
};

/**
 * Batch 4.6-min B (BATCH-4.6MIN-B-DESIGN.md §12–§14): the database holds the session-replacement
 * invariants by itself, whatever path writes. Each case runs in a fresh copy of a template that has
 * every committed migration plus the synthetic fixture; it commits or is refused as specified, and
 * afterwards an independent state check (state-audit.sql) must find nothing. Raw SQL on purpose.
 * Disposable databases and synthetic data only.
 */
describe('attendance session replacement: database invariants (PostgreSQL)', () => {
  const base = new URL(process.env.DATABASE_URL ?? '');
  const suffix = randomBytes(4).toString('hex');
  /** Every committed migration plus fixture.sql (the attack replay) … */
  const baseTemplate = `iok_arep_base_${suffix}_test`;
  /** … plus fixture-d3.sql (every other case). */
  const template = `iok_arep_tpl_${suffix}_test`;
  const caseDb = `iok_arep_case_${suffix}_test`;
  const url = (name: string) => {
    const target = new URL(base);
    target.pathname = `/${name}`;
    return target.toString();
  };
  let admin: pg.Client;
  let templateFingerprint = '';
  const fingerprintQuery = cases.find((c) => c.postExpected === TEMPLATE)?.post;

  beforeAll(async () => {
    assertSafeTestDatabase(process.env);
    admin = await connect(base.toString());
    await admin.query(`CREATE DATABASE "${baseTemplate}"`);
    const env = { ...process.env, ...TEST_ENV, DATABASE_URL: url(baseTemplate) };
    assertSafeTestDatabase(env);
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    const baseSql = await connect(url(baseTemplate));
    try {
      const loaded = await runStatements(baseSql, FIXTURE);
      expect(loaded.error?.message ?? null).toBeNull();
      expect(await violations(baseSql), 'the base fixture is consistent').toBe('');
    } finally {
      await baseSql.end();
    }
    await admin.query(`CREATE DATABASE "${template}" TEMPLATE "${baseTemplate}"`);
    const sql = await connect(url(template));
    try {
      const loaded = await runStatements(sql, FIXTURE_D3);
      expect(loaded.error?.message ?? null).toBeNull();
      expect(await violations(sql), 'the fixture itself is consistent').toBe('');
      if (fingerprintQuery) templateFingerprint = await psqlOutput(sql, fingerprintQuery);
    } finally {
      await sql.end();
    }
  }, 300_000);

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${caseDb}" WITH (FORCE)`).catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`).catch(() => undefined);
    await admin
      .query(`DROP DATABASE IF EXISTS "${baseTemplate}" WITH (FORCE)`)
      .catch(() => undefined);
    await admin.end();
  });

  async function fresh(from = template): Promise<void> {
    await admin.query(`DROP DATABASE IF EXISTS "${caseDb}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${caseDb}" TEMPLATE "${from}"`);
  }
  async function violations(sql: pg.Client): Promise<string> {
    return psqlOutput(sql, [STATE_AUDIT]);
  }
  const matches = (pattern: string | undefined, text: string) =>
    !pattern || new RegExp(pattern).test(text);

  for (const [suite, label] of Object.entries(SUITES)) {
    describe(label, () => {
      for (const c of cases.filter((k) => k.suite === suite)) {
        it(`${c.id}: ${c.title} → ${c.expect}`, async () => {
          await fresh(c.suite === 'attacks' ? baseTemplate : template);
          const sql = await connect(url(caseDb));
          try {
            const outcome = await runStatements(sql, c.statements);
            // The prototype harness matched the error line for single cases and the whole psql
            // output (detail, hint, context) for the attack replay.
            const text =
              c.suite === 'attacks' ? errorText(outcome.error) : (outcome.error?.message ?? '');
            if (c.expect === 'COMMIT') expect(outcome.error?.message ?? null).toBeNull();
            else {
              expect(outcome.ok, 'refused').toBe(false);
              expect(text).toMatch(new RegExp(c.error ?? '.'));
            }
            // The attack setups write evidence outside the protocol on purpose (for example a
            // BREAK_START with no break), so the replay keeps its own check: the invariant view.
            if (c.suite === 'attacks') expect(await psqlOutput(sql, [VIEW_CHECK]), 'view').toBe('');
            else expect(await violations(sql), 'state audit').toBe('');
            if (c.post && c.postExpected !== undefined) {
              const expected = c.postExpected === TEMPLATE ? templateFingerprint : c.postExpected;
              expect(await psqlOutput(sql, c.post)).toBe(expected);
            }
          } finally {
            await sql.end();
          }
        }, 60_000);
      }
    });
  }

  /**
   * Deterministic interleavings (design §13 K1–K7): a controller holds advisory lock 42; X does its
   * writes (taking the Person lock) and then waits on 42; Y starts only after X is seen waiting and
   * must be seen blocked on a lock before 42 is released.
   */
  describe('concurrency: the Person lock serializes competing writers', () => {
    for (const k of concurrency) {
      it(`${k.id}: ${k.title}`, async () => {
        await fresh();
        const open = async (name: string) => {
          const client = new pg.Client({ connectionString: url(caseDb), application_name: name });
          await client.connect();
          return client;
        };
        const [ctl, x, y, watch] = await Promise.all([
          open('arep_ctl'),
          open('arep_x'),
          open('arep_y'),
          open('arep_watch'),
        ]);
        const waitFor = async (query: string) => {
          for (let i = 0; i < 150; i += 1) {
            if ((await watch.query<{ v: boolean }>(query)).rows[0]?.v) return true;
            await new Promise((r) => setTimeout(r, 100));
          }
          return false;
        };
        try {
          const setup = await runStatements(watch, k.setup);
          expect(setup.error?.message ?? null).toBeNull();
          await ctl.query('SELECT pg_advisory_lock(42)');
          const xDone = runStatements(x, ['BEGIN', ...k.x, 'SELECT pg_advisory_lock(42)', k.xEnd]);
          expect(
            await waitFor(`SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
              WHERE a.application_name = 'arep_x' AND l.locktype = 'advisory' AND l.objid = 42
                AND NOT l.granted) AS v`),
            'X waits on the controller holding its Person lock',
          ).toBe(true);
          const yDone = runStatements(y, ['BEGIN', ...k.y, 'COMMIT']);
          const blocked = await waitFor(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE application_name = 'arep_y' AND wait_event_type = 'Lock') AS v`);
          await ctl.query('SELECT pg_advisory_unlock(42)');
          const [xr, yr] = await Promise.all([xDone, yDone]);
          expect(blocked, 'Y blocked while X held the Person lock').toBe(true);
          for (const [result, expected] of [
            [xr, k.xExpect],
            [yr, k.yExpect],
          ] as const) {
            if (expected === 'ok') expect(result.error?.message ?? null).toBeNull();
            else {
              expect(result.ok).toBe(false);
              expect(matches(expected, result.error?.message ?? '')).toBe(true);
            }
          }
          expect(await violations(watch), 'state audit').toBe('');
          if (k.post && k.postExpected !== undefined)
            expect(await psqlOutput(watch, k.post)).toBe(k.postExpected);
        } finally {
          await Promise.all([ctl, x, y, watch].map((c) => c.end().catch(() => undefined)));
        }
      }, 90_000);
    }
  });
});
