import type { INestApplication } from '@nestjs/common';
import { personCreatedResponseSchema, problemDetailsSchema } from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import {
  attempt,
  barrier,
  cancelDuty,
  connectForRaces,
  insertDuty,
  insertTemplateDuty,
  jitter,
  type Keys,
  moveDuty,
  pgCode,
  publishDuty,
  slot,
  TEST_DEADLOCK_TIMEOUT,
} from './support/schedule-sql.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Phase 3, Batch 3.1A: the approved concurrency suite R10.6 for Option A (S11: `btree_gist`
 * exclusion constraints, deferrable; deferred containment triggers). Synthetic data only.
 *
 * - T1 concurrent conflicting inserts, for I1 (working) and I2 (published): exactly one commits
 *   (SA81: 200 runs each).
 * - T2 insert versus update into the same slot.
 * - T3 swap: inside one transaction it commits (deferred); split across two, one fails.
 * - T4 opposite-order multi-row updates (deadlocks recorded); service paths never deadlock.
 * - T5 key change: a duty never moves to another assignment.
 * - T6 containment race (I6): a new duty versus the assignment's end date. The coverage parts
 *   (I3–I5) arrive with coverage in Batch 3.3.
 * - T7 is Option B only (not approved): excluded.
 * - T8 randomized stress: 8 workers over a small key space; the invariant view stays empty.
 * - T9 restore audit: scripts/backup-restore-rehearsal.sh checks the view after a restore.
 * - T10 mutation: with the exclusion constraint removed (scratch database), T1 and T8 detect it.
 *
 * Every test ends with the invariant view empty (SA67).
 */
describe('scheduling concurrency (PostgreSQL, R10.6 Option A)', () => {
  let app: INestApplication;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let program: string;
  let position: string;
  let a: pg.Client;
  let b: pg.Client;
  const today = torontoToday();
  const RUNS = Number(process.env.SCHEDULE_T1_RUNS ?? 200);
  const STRESS_OPS = Number(process.env.SCHEDULE_STRESS_OPS ?? 2000);

  async function keys(): Promise<Keys> {
    // Fully random synthetic names: hundreds of Persons are created here, and similar names
    // would trip the Phase 2 duplicate-person check (409 POSSIBLE_DUPLICATE).
    const person = personCreatedResponseSchema.parse(
      s.ok(
        await s.call(owner, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: `Syn${s.letters()}${s.letters()}`,
          legalFamilyName: `Con${s.letters()}${s.letters()}`,
          ageCategory: 'KNOWN_ADULT',
        }),
        201,
      ).body,
    ).id;
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
    const asg = await s.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      startDate: '2026-01-01',
    });
    return { assignment: asg.id, person, program, position };
  }

  async function violations(c: pg.Client = a) {
    return (
      await c.query<{ invariant: string; entity_id: string }>(
        'SELECT invariant, entity_id FROM schedule_invariant_violations',
      )
    ).rows;
  }

  const live = async (k: Keys) =>
    Number(
      (
        await a.query<{ n: string }>(
          `SELECT count(*) AS n FROM shift_occurrences WHERE assignment_id = $1 AND status <> 'CANCELLED'`,
          [k.assignment],
        )
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    program = await s.program(owner);
    position = await s.position(owner);
    a = await connectForRaces();
    b = await connectForRaces();
  });

  afterAll(async () => {
    expect(await violations()).toEqual([]);
    await a.end();
    await b.end();
    await app.close();
  });

  /** Two transactions reach COMMIT together (randomized order); returns both outcomes. */
  async function race(
    first: (c: pg.Client) => Promise<void>,
    second: (c: pg.Client) => Promise<void>,
  ) {
    const meet = barrier(2);
    return Promise.all([
      attempt(a, first, async () => {
        await meet();
        await jitter();
      }),
      attempt(b, second, async () => {
        await meet();
        await jitter();
      }),
    ]);
  }

  it('test configuration (Option A): the race connections detect a genuine deadlock after 100 ms', async () => {
    // The effective setting on the very connections that run the races.
    for (const c of [a, b]) {
      const row = (await c.query<{ deadlock_timeout: string }>('SHOW deadlock_timeout')).rows[0];
      expect(row?.deadlock_timeout).toBe(TEST_DEADLOCK_TIMEOUT);
    }
    // A genuine deadlock (opposite lock order): PostgreSQL still detects it and aborts exactly
    // one transaction with 40P01; the other then acquires its lock and commits.
    const k1 = Math.floor(Math.random() * 1e12);
    const k2 = k1 + 1;
    const grab = (c: pg.Client, key: number) =>
      c.query('SELECT pg_advisory_xact_lock($1)', [key]).then(
        () => 'acquired' as const,
        async (error: unknown) => {
          // An aborted transaction keeps its locks until it ends: end it so the survivor runs.
          await c.query('ROLLBACK');
          return pgCode(error);
        },
      );
    let outcomes: (string | null)[];
    let elapsed: number;
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      await a.query('SELECT pg_advisory_xact_lock($1)', [k1]);
      await b.query('SELECT pg_advisory_xact_lock($1)', [k2]);
      const started = performance.now();
      outcomes = await Promise.all([grab(a, k2), grab(b, k1)]);
      elapsed = performance.now() - started;
      const survivor = outcomes[0] === 'acquired' ? a : b;
      await survivor.query('COMMIT');
    } finally {
      // Whatever happened, leave both race connections outside any transaction (a no-op
      // warning if already ended), so a failure here cannot poison the later races.
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
    }
    expect([...outcomes].sort()).toEqual(['40P01', 'acquired']);
    // Detected well before the 1 s PostgreSQL default would allow.
    expect(elapsed).toBeLessThan(1_000);
    // Both sessions are idle and usable again; no lock is left behind.
    for (const c of [a, b]) {
      expect((await c.query<{ s: number }>('SELECT 1 AS s')).rows[0]?.s).toBe(1);
    }
    const held = await a.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory'
         AND ((classid::bigint << 32) | objid::bigint) IN ($1, $2)`,
      [k1, k2],
    );
    expect(Number(held.rows[0]?.n)).toBe(0);
  });

  it(`T1/I1: concurrent conflicting inserts — exactly one commits (${RUNS} runs)`, async () => {
    const k = await keys();
    for (let run = 0; run < RUNS; run++) {
      const h = run % 20;
      const [x, y] = await race(
        async (c) => void (await insertDuty(c, k, h)),
        async (c) => void (await insertDuty(c, k, h)),
      );
      const committed = [x, y].filter((r) => r.ok).length;
      expect({ run, committed }).toEqual({ run, committed: 1 });
      const failed = [x, y].find((r) => !r.ok);
      // The loser fails with 23P01, or with 40P01 when both deferred checks wait on each other
      // at commit (PostgreSQL then aborts one): either way exactly one commits.
      expect(['23P01', '40P01']).toContain(failed && !failed.ok ? failed.code : null);
      // Free the slot for the next lap.
      const id = (
        await a.query<{ id: string }>(
          `SELECT id FROM shift_occurrences WHERE assignment_id = $1 AND status <> 'CANCELLED'`,
          [k.assignment],
        )
      ).rows[0]?.id as string;
      expect((await attempt(a, (c) => cancelDuty(c, id))).ok).toBe(true);
    }
    expect(await violations()).toEqual([]);
  });

  it(`T1/I2: concurrent conflicting publications — exactly one commits (${RUNS} runs)`, async () => {
    for (let run = 0; run < RUNS; run++) {
      // A fresh assignment per lap (a published duty keeps its published slot). Two drafts in
      // different slots; each transaction moves its duty into slot 2, publishes it, then moves
      // the working copy back. Only the published intervals (I2) collide.
      const k = await keys();
      let p = '';
      let q = '';
      expect(
        (
          await attempt(a, async (c) => {
            p = await insertDuty(c, k, 10);
            q = await insertDuty(c, k, 11);
          })
        ).ok,
      ).toBe(true);
      const [x, y] = await race(
        async (c) => {
          await moveDuty(c, p, 2);
          await publishDuty(c, p);
          await moveDuty(c, p, 10);
        },
        async (c) => {
          await moveDuty(c, q, 2);
          await publishDuty(c, q);
          await moveDuty(c, q, 11);
        },
      );
      const committed = [x, y].filter((r) => r.ok).length;
      expect({ run, committed }).toEqual({ run, committed: 1 });
      const failed = [x, y].find((r) => !r.ok);
      // The loser fails with 23P01, or with 40P01 when both deferred checks wait on each other
      // at commit (PostgreSQL then aborts one): either way exactly one commits.
      expect(['23P01', '40P01']).toContain(failed && !failed.ok ? failed.code : null);
      if (failed && !failed.ok && failed.code === '23P01') {
        expect(failed.message).toMatch(/published_no_overlap/);
      }
    }
    expect(await violations()).toEqual([]);
  }, 600_000);

  it('D1: concurrent materialization of one template date — exactly one live duty commits', async () => {
    for (let run = 0; run < 50; run++) {
      const k = await keys();
      const t = await s.template(owner, {
        assignmentId: k.assignment,
        weekdays: [2],
        startDate: '2027-06-01',
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      // Different slots, so only the template-date key (not I1) can refuse the second.
      const [x, y] = await race(
        async (c) => void (await insertTemplateDuty(c, k, t.template.id, 1)),
        async (c) => void (await insertTemplateDuty(c, k, t.template.id, 5)),
      );
      expect({ run, committed: [x, y].filter((r) => r.ok).length }).toEqual({ run, committed: 1 });
      for (const r of [x, y]) if (!r.ok) expect(['23P01', '40P01']).toContain(r.code);
      // After the live duty is cancelled, the date can be materialized again (D1).
      const live = (
        await a.query<{ id: string }>(
          `SELECT id FROM shift_occurrences WHERE template_id = $1 AND status <> 'CANCELLED'`,
          [t.template.id],
        )
      ).rows[0]?.id as string;
      expect((await attempt(a, (c) => cancelDuty(c, live))).ok).toBe(true);
      expect(
        (await attempt(a, async (c) => void (await insertTemplateDuty(c, k, t.template.id, 7)))).ok,
      ).toBe(true);
    }
    expect(await violations()).toEqual([]);
  }, 300_000);

  it('T2: an update into a slot races an insert into it — exactly one commits', async () => {
    const k = await keys();
    for (let run = 0; run < 50; run++) {
      let x = '';
      expect((await attempt(a, async (c) => void (x = await insertDuty(c, k, 1)))).ok).toBe(true);
      const [r1, r2] = await race(
        (c) => moveDuty(c, x, 5),
        async (c) => void (await insertDuty(c, k, 5)),
      );
      expect([r1, r2].filter((r) => r.ok)).toHaveLength(1);
      for (const r of [r1, r2]) if (!r.ok) expect(['23P01', '40P01']).toContain(r.code);
      const ids = (
        await a.query<{ id: string }>(
          `SELECT id FROM shift_occurrences WHERE assignment_id = $1 AND status <> 'CANCELLED'`,
          [k.assignment],
        )
      ).rows.map((r) => r.id);
      for (const id of ids) expect((await attempt(a, (c) => cancelDuty(c, id))).ok).toBe(true);
    }
    expect(await violations()).toEqual([]);
  });

  it('T3: a swap commits inside one transaction (deferred) and fails when split', async () => {
    const k = await keys();
    let x = '';
    let y = '';
    expect(
      (
        await attempt(a, async (c) => {
          x = await insertDuty(c, k, 1);
          y = await insertDuty(c, k, 2);
        })
      ).ok,
    ).toBe(true);
    // One transaction: x → 2 while y still holds 2, then y → 1. Deferred: commits.
    expect(
      (
        await attempt(a, async (c) => {
          await moveDuty(c, x, 2);
          await moveDuty(c, y, 1);
        })
      ).ok,
    ).toBe(true);
    const at = async (id: string) =>
      (
        await a.query<{ start_at: Date }>('SELECT start_at FROM shift_occurrences WHERE id = $1', [
          id,
        ])
      ).rows[0]?.start_at as Date;
    expect((await at(x)).toISOString()).toBe(slot(2).start);
    expect((await at(y)).toISOString()).toBe(slot(1).start);
    // Split: each half alone conflicts with the other's committed row; never both commit.
    const [r1, r2] = await race(
      (c) => moveDuty(c, x, 1),
      (c) => moveDuty(c, y, 2),
    );
    expect([r1, r2].filter((r) => r.ok).length).toBeLessThan(2);
    for (const r of [r1, r2]) if (!r.ok) expect(['23P01', '40P01']).toContain(r.code);
    expect(await violations()).toEqual([]);
  });

  it('T4: opposite-order multi-row updates never violate; service paths never deadlock', async () => {
    const k = await keys();
    let x = '';
    let y = '';
    expect(
      (
        await attempt(a, async (c) => {
          x = await insertDuty(c, k, 1);
          y = await insertDuty(c, k, 3);
        })
      ).ok,
    ).toBe(true);
    let deadlocks = 0;
    for (let run = 0; run < 20; run++) {
      const [r1, r2] = await Promise.all([
        attempt(a, async (c) => {
          await moveDuty(c, x, run % 2 === 0 ? 5 : 1);
          await jitter(5);
          await moveDuty(c, y, run % 2 === 0 ? 7 : 3);
        }),
        attempt(b, async (c) => {
          await moveDuty(c, y, run % 2 === 0 ? 9 : 11);
          await jitter(5);
          await moveDuty(c, x, run % 2 === 0 ? 13 : 15);
        }),
      ]);
      for (const r of [r1, r2]) {
        if (!r.ok) {
          expect(['40P01', '23505']).toContain(r.code);
          if (r.code === '40P01') deadlocks += 1;
        }
      }
    }
    // Recorded, not asserted: raw opposite-order writers may deadlock (PostgreSQL aborts one).
    process.stdout.write(`T4 raw opposite-order deadlocks: ${deadlocks}/20\n`);
    expect(await violations()).toEqual([]);

    // Service paths lock the Person first, so concurrent schedule writes of one Person
    // serialize: no 500 and no deadlock, only success or a clean 409.
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
    const asg1 = await s.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      startDate: '2026-01-01',
    });
    const asg2 = await s.assignment(owner, e.id, {
      positionId: await s.position(owner),
      programId: program,
      startDate: '2026-01-01',
    });
    const t = await s.template(owner, {
      assignmentId: asg1.id,
      weekdays: [1, 2, 3, 4, 5],
      startDate: addDays(today, 1),
      endDate: addDays(today, 60),
      localStartTime: '08:00',
      localEndTime: '09:00',
    });
    s.ok(
      await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, { version: 1 }),
      200,
    );
    const dutyRows = await s.prisma.shiftOccurrence.findMany({
      where: { templateId: t.template.id },
      take: 10,
    });
    const codeOf = (res: request.Response) =>
      res.status >= 400
        ? problemDetailsSchema.parse(JSON.parse(res.text)).code
        : String(res.status);
    const calls = [
      s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
        version: 2,
        localEndTime: '09:30',
        reason: 'Synthetic concurrent edit',
      }),
      ...dutyRows.map((d) =>
        s.call(owner, 'post', `/schedules/occurrences/${d.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: d.version,
          reason: 'Synthetic concurrent cancel',
        }),
      ),
      ...[1, 2, 3, 4].map((n) =>
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: asg2.id,
          localDate: addDays(today, n),
          localStartTime: '08:00',
          localEndTime: '09:00',
          reason: 'Synthetic concurrent create',
        }),
      ),
    ];
    const codes = (await Promise.all(calls)).map(codeOf);
    for (const c of codes) expect(['200', '201', 'CONFLICT']).toContain(c);
    expect(codes.filter((c) => c === '201')).toHaveLength(4);
    expect(await violations()).toEqual([]);
  }, 120_000);

  it('T5: a duty never moves to another assignment', async () => {
    const k1 = await keys();
    const k2 = await keys();
    let x = '';
    expect((await attempt(a, async (c) => void (x = await insertDuty(c, k1, 1)))).ok).toBe(true);
    expect((await attempt(a, async (c) => void (await insertDuty(c, k2, 1)))).ok).toBe(true);
    const moved = await attempt(a, async (c) => {
      await c.query(
        'UPDATE shift_occurrences SET assignment_id = $2, person_id = $3 WHERE id = $1',
        [x, k2.assignment, k2.person],
      );
    });
    expect(moved.ok).toBe(false);
    expect(moved.ok ? '' : moved.message).toMatch(/immutable/);
    expect(await violations()).toEqual([]);
  });

  it('T6/I6: a new duty races the assignment ending before it — exactly one commits', async () => {
    let duty = 0;
    let end = 0;
    for (let run = 0; run < 30; run++) {
      const k = await keys();
      const [r1, r2] = await race(
        async (c) => void (await insertDuty(c, k, 4)),
        async (c) => {
          await c.query(
            `UPDATE assignments SET end_date = DATE '2027-05-01', version = version + 1,
               updated_at = now() WHERE id = $1`,
            [k.assignment],
          );
        },
      );
      expect([r1, r2].filter((r) => r.ok)).toHaveLength(1);
      if (r1.ok) duty += 1;
      if (r2.ok) end += 1;
      for (const r of [r1, r2]) {
        if (!r.ok) {
          expect(['23514', '40P01']).toContain(r.code);
          if (r.code === '23514') expect(r.message).toMatch(/schedule_containment|schedule_impact/);
        }
      }
      // Either the duty exists within an open assignment, or the assignment ended with none.
      const row = (
        await a.query<{ end_date: Date | null }>('SELECT end_date FROM assignments WHERE id = $1', [
          k.assignment,
        ])
      ).rows[0];
      expect(row?.end_date === null ? 1 : 0).toBe(await live(k));
    }
    process.stdout.write(`T6 winners: duty ${duty}, assignment end ${end}\n`);
    expect(await violations()).toEqual([]);
  }, 120_000);

  /** T8 workload: random insert/move/cancel/publish over a small key space. */
  async function stress(url: string | undefined, ks: Keys[], workers: number, ops: number) {
    const unexpected: string[] = [];
    const tally: Record<string, number> = {};
    const clients = await Promise.all(Array.from({ length: workers }, () => connectForRaces(url)));
    try {
      await Promise.all(
        clients.map(async (c) => {
          for (let i = 0; i < ops; i++) {
            const k = ks[Math.floor(Math.random() * ks.length)] as Keys;
            const op = Math.floor(Math.random() * 10);
            const h = Math.floor(Math.random() * 8);
            const r = await attempt(c, async (tx) => {
              if (op < 4) {
                await insertDuty(tx, k, h);
                return;
              }
              const row = (
                await tx.query(
                  `SELECT id, status FROM shift_occurrences WHERE assignment_id = $1
                     AND status <> 'CANCELLED' ORDER BY random() LIMIT 1 FOR UPDATE`,
                  [k.assignment],
                )
              ).rows[0] as { id: string; status: string } | undefined;
              if (!row) return;
              if (op < 7) await moveDuty(tx, row.id, h);
              else if (op < 9) await cancelDuty(tx, row.id);
              else await publishDuty(tx, row.id);
            });
            const key = r.ok ? 'ok' : (r.code ?? 'unknown');
            tally[key] = (tally[key] ?? 0) + 1;
            if (!r.ok && !['23P01', '40P01', '23505'].includes(r.code ?? '')) {
              unexpected.push(r.message);
            }
          }
        }),
      );
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    return { unexpected, tally };
  }

  it(`T8: randomized stress (8 workers × ${STRESS_OPS} operations) leaves no violation`, async () => {
    const ks = [await keys(), await keys(), await keys()];
    const { unexpected, tally } = await stress(undefined, ks, 8, STRESS_OPS);
    process.stdout.write(`T8 outcomes ${JSON.stringify(tally)}\n`);
    expect(unexpected.slice(0, 5)).toEqual([]);
    expect(tally.ok ?? 0).toBeGreaterThan(STRESS_OPS);
    expect(tally['23P01'] ?? 0).toBeGreaterThan(0);
    expect(await violations()).toEqual([]);
    // Independently of the view: no two live duties of one assignment overlap.
    const overlaps = await a.query<{ n: string }>(
      `SELECT count(*) AS n FROM shift_occurrences x JOIN shift_occurrences y
         ON x.assignment_id = y.assignment_id AND x.id < y.id
        AND tstzrange(x.start_at, x.end_at, '[)') && tstzrange(y.start_at, y.end_at, '[)')
       WHERE x.status <> 'CANCELLED' AND y.status <> 'CANCELLED'
         AND x.assignment_id = ANY($1::uuid[])`,
      [ks.map((k) => k.assignment)],
    );
    expect(Number(overlaps.rows[0]?.n)).toBe(0);
  }, 900_000);

  describe('T10: mutation — without the exclusion constraint the suite detects it', () => {
    let scratch: ScratchDatabase;
    let scratchApp: INestApplication;
    let m1: pg.Client;
    let m2: pg.Client;

    beforeAll(async () => {
      scratch = await createScratchDatabase('schedmut');
      scratchApp = await startApp(
        testConfig({
          DATABASE_URL: scratch.url,
          LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
          LOGIN_RATE_LIMIT_PER_IP: '10000',
          RATE_LIMIT_MAX: '100000',
        }),
      );
      m1 = await connectForRaces(scratch.url);
      m2 = await connectForRaces(scratch.url);
      // The mutation: remove I1's exclusion constraint (only in this scratch database).
      await m1.query(
        'ALTER TABLE shift_occurrences DROP CONSTRAINT shift_occurrences_assignment_no_overlap',
      );
    }, 120_000);

    afterAll(async () => {
      await m1?.end();
      await m2?.end();
      await scratchApp?.close();
      await scratch?.drop();
    });

    it('T1 and T8 fail: double-booked duties commit and the invariant view reports them', async () => {
      const sc = scheduleClient(scratchApp);
      const o = await actorWith(scratchApp, ['OWNER'], 'Synthetic Owner');
      const prog = await sc.program(o);
      const pos = await sc.position(o);
      const person = await sc.person(o);
      const e = await sc.engagement(o, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
      const asg = await sc.assignment(o, e.id, {
        positionId: pos,
        programId: prog,
        startDate: '2026-01-01',
      });
      const k: Keys = { assignment: asg.id, person, program: prog, position: pos };
      const meet = barrier(2);
      const [x, y] = await Promise.all([
        attempt(m1, async (c) => void (await insertDuty(c, k, 1)), meet),
        attempt(m2, async (c) => void (await insertDuty(c, k, 1)), meet),
      ]);
      // Under the mutation BOTH commit: T1's "exactly one" assertion would fail.
      expect([x, y].filter((r) => r.ok)).toHaveLength(2);
      await stress(scratch.url, [k], 4, 100);
      const found = (
        await m1.query<{ invariant: string }>(
          `SELECT invariant FROM schedule_invariant_violations WHERE invariant = 'I1'`,
        )
      ).rows;
      expect(found.length).toBeGreaterThan(0);
    }, 300_000);
  });

  it('reports PostgreSQL error codes (helper sanity)', () => {
    expect(pgCode({ code: '23P01' })).toBe('23P01');
    expect(pgCode(new Error('x'))).toBeNull();
  });
});
