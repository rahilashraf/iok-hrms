import type { INestApplication } from '@nestjs/common';
import { personCreatedResponseSchema, timetableSaveResponseSchema } from '@iok/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import {
  attempt,
  barrier,
  connect,
  insertSlot,
  insertSlotDuty,
  jitter,
  type Keys,
} from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.1B: concurrency of responsibility slots (R10 rules applied to I8 and I9).
 * - Service: identical saves run concurrently write each slot once; competing reassignments of
 *   one slot serialize into a valid succession chain with one live holder.
 * - Database: concurrent duplicate slot keys (I8) and concurrent second holders of a SINGLE slot
 *   (I9, lock-then-search deferred trigger): exactly one commits.
 * - Mutation: without the I8 constraint, the I9 trigger or the I9 exclusion (scratch database),
 *   the same races commit twice and the invariant view reports it.
 */
describe('timetable concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let t: ReturnType<typeof timetableClient>;
  let owner: Actor;
  let program: string;
  let position: string;
  let a: pg.Client;
  let b: pg.Client;
  const today = torontoToday();
  const RUNS = Number(process.env.SCHEDULE_T1_RUNS ?? 200);

  async function keys(
    client = t,
    by = owner,
    programId = program,
    positionId = position,
  ): Promise<Keys> {
    const person = personCreatedResponseSchema.parse(
      client.ok(
        await client.call(by, 'post', '/people', {
          legalGivenNames: `Syn${client.letters()}${client.letters()}`,
          legalFamilyName: `Slot${client.letters()}${client.letters()}`,
          ageCategory: 'KNOWN_ADULT',
        }),
        201,
      ).body,
    ).id;
    const e = await client.engagement(by, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
    const asg = await client.assignment(by, e.id, {
      positionId,
      programId,
      startDate: '2026-01-01',
    });
    return { assignment: asg.id, person, program: programId, position: positionId };
  }

  const violations = async (c: pg.Client = a) =>
    (await c.query<{ invariant: string }>('SELECT invariant FROM schedule_invariant_violations'))
      .rows;

  async function race(
    first: (c: pg.Client) => Promise<unknown>,
    second: (c: pg.Client) => Promise<unknown>,
    x = a,
    y = b,
  ) {
    const meet = barrier(2);
    return Promise.all([
      attempt(
        x,
        async (c) => void (await first(c)),
        async () => {
          await meet();
          await jitter();
        },
      ),
      attempt(
        y,
        async (c) => void (await second(c)),
        async () => {
          await meet();
          await jitter();
        },
      ),
    ]);
  }

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    program = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
    position = await t.position(owner, `Imam ${t.letters()}`);
    a = await connect();
    b = await connect();
  });

  afterAll(async () => {
    expect(await violations()).toEqual([]);
    await a.end();
    await b.end();
    await app.close();
  });

  it('identical saves in parallel write every slot exactly once', async () => {
    const holders = await Promise.all([keys(), keys(), keys()]);
    const cells = [1, 2, 3, 4, 5].flatMap((n) =>
      ['salah:fajr', 'salah:dhuhr', 'salah:asr'].map((seriesKey, i) => ({
        localDate: addDays(today, 30 + n),
        seriesKey,
        localStartTime: ['05:30', '13:15', '15:30'][i] as string,
        localEndTime: ['06:00', '13:45', '16:00'][i] as string,
        holders: [{ assignmentId: holders[i]?.assignment as string }],
      })),
    );
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        t.call(owner, 'put', '/schedules/series/timetable', {
          programId: program,
          from: today,
          to: addDays(today, 60),
          cells,
          reason: 'Synthetic parallel save',
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    const created = results
      .map((r) => timetableSaveResponseSchema.parse(r.body).summary.slotsCreated)
      .reduce((x, y) => x + y, 0);
    expect(created).toBe(cells.length);
    expect(
      await t.prisma.responsibilitySlot.count({
        where: {
          programId: program,
          localDate: { gte: new Date(`${addDays(today, 31)}T00:00:00Z`) },
        },
      }),
    ).toBe(cells.length);
    expect(
      await t.prisma.shiftOccurrence.count({
        where: { programId: program, slotId: { not: null }, status: { not: 'CANCELLED' } },
      }),
    ).toBe(cells.length);
  });

  it('competing reassignments of one slot serialize into one live holder and a valid chain', async () => {
    for (let run = 0; run < 5; run++) {
      const [x, y, z] = await Promise.all([keys(), keys(), keys()]);
      const date = addDays(today, 40 + run);
      const save = (holder: string) =>
        t.call(owner, 'put', '/schedules/series/timetable', {
          programId: program,
          from: today,
          to: addDays(today, 60),
          cells: [
            {
              localDate: date,
              seriesKey: 'salah:isha',
              localStartTime: '19:30',
              localEndTime: '20:00',
              holders: [{ assignmentId: holder }],
            },
          ],
          reason: 'Synthetic competing save',
        });
      expect((await save(x?.assignment as string)).status).toBe(200);
      const results = await Promise.all([
        save(y?.assignment as string),
        save(z?.assignment as string),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      const slot = await t.prisma.responsibilitySlot.findFirstOrThrow({
        where: {
          programId: program,
          seriesKey: 'salah:isha',
          localDate: new Date(`${date}T00:00:00Z`),
        },
      });
      const duties = await t.prisma.shiftOccurrence.findMany({ where: { slotId: slot.id } });
      expect(duties.filter((d) => d.status !== 'CANCELLED')).toHaveLength(1);
      expect(duties).toHaveLength(3);
      // Follow the succession chain from the first holder: each successor succeeds the duty
      // cancelled just before it, and the chain ends at the one live holder.
      const first = duties.find((d) => d.succeedsOccurrenceId === null);
      const second = duties.find((d) => d.succeedsOccurrenceId === first?.id);
      const third = duties.find((d) => d.succeedsOccurrenceId === second?.id);
      expect(first?.assignmentId).toBe(x?.assignment);
      expect([first?.status, second?.status, third?.status]).toEqual([
        'CANCELLED',
        'CANCELLED',
        'DRAFT',
      ]);
    }
    expect(await violations()).toEqual([]);
  });

  it(`I8: concurrent inserts of one slot key — exactly one commits (${RUNS} runs)`, async () => {
    for (let run = 0; run < RUNS; run++) {
      const series = `salah:k${run}x${t.letters()}`;
      const [r1, r2] = await race(
        (c) => insertSlot(c, program, series, 9),
        (c) => insertSlot(c, program, series, 9),
      );
      expect({ run, committed: [r1, r2].filter((r) => r.ok).length }).toEqual({
        run,
        committed: 1,
      });
      for (const r of [r1, r2]) if (!r.ok) expect(['23P01', '40P01']).toContain(r.code);
    }
    expect(await violations()).toEqual([]);
  }, 300_000);

  it(`I9: concurrent second holders of a SINGLE slot — exactly one commits (${Math.min(RUNS, 100)} runs)`, async () => {
    for (let run = 0; run < Math.min(RUNS, 100); run++) {
      // Fresh holders per run, so only the SINGLE rule (not I1) can refuse the second.
      const [x, y] = await Promise.all([keys(), keys()]);
      let slotId = '';
      expect(
        (
          await attempt(
            a,
            async (c) =>
              void (slotId = await insertSlot(c, program, `salah:s${run}x${t.letters()}`, 10)),
          )
        ).ok,
      ).toBe(true);
      const [r1, r2] = await race(
        (c) => insertSlotDuty(c, x as Keys, slotId),
        (c) => insertSlotDuty(c, y as Keys, slotId),
      );
      expect({ run, committed: [r1, r2].filter((r) => r.ok).length }).toEqual({
        run,
        committed: 1,
      });
      for (const r of [r1, r2]) {
        if (!r.ok) {
          expect(['23514', '40P01']).toContain(r.code);
          if (r.code === '23514') expect(r.message).toMatch(/slot_holder_limit/);
        }
      }
    }
    expect(await violations()).toEqual([]);
  }, 300_000);

  it('I9: a JOINT slot accepts concurrent holders of different assignments', async () => {
    const [x, y] = await Promise.all([keys(), keys()]);
    let slotId = '';
    expect(
      (
        await attempt(
          a,
          async (c) =>
            void (slotId = await insertSlot(c, program, `salah:j${t.letters()}`, 11, 'JOINT')),
        )
      ).ok,
    ).toBe(true);
    const [r1, r2] = await race(
      (c) => insertSlotDuty(c, x as Keys, slotId),
      (c) => insertSlotDuty(c, y as Keys, slotId),
    );
    expect([r1.ok, r2.ok]).toEqual([true, true]);
    expect(await violations()).toEqual([]);
  });

  describe('mutation: the races commit twice without the I8/I9 guarantees', () => {
    let scratch: ScratchDatabase;
    let scratchApp: INestApplication;
    let m1: pg.Client;
    let m2: pg.Client;
    let st: ReturnType<typeof timetableClient>;
    let o: Actor;
    let prog: string;
    let pos: string;

    beforeAll(async () => {
      scratch = await createScratchDatabase('slotmut');
      scratchApp = await startApp(
        testConfig({
          DATABASE_URL: scratch.url,
          LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
          LOGIN_RATE_LIMIT_PER_IP: '10000',
          RATE_LIMIT_MAX: '100000',
        }),
      );
      st = timetableClient(scratchApp);
      o = await actorWith(scratchApp, ['OWNER'], 'Synthetic Owner');
      prog = await st.program(o);
      pos = await st.position(o);
      m1 = await connect(scratch.url);
      m2 = await connect(scratch.url);
    }, 120_000);

    afterAll(async () => {
      await m1?.end();
      await m2?.end();
      await scratchApp?.close();
      await scratch?.drop();
    });

    const scratchKeys = () => keys(st, o, prog, pos);
    const found = async (invariant: string) =>
      (
        await m1.query<{ n: string }>(
          'SELECT count(*) AS n FROM schedule_invariant_violations WHERE invariant = $1',
          [invariant],
        )
      ).rows[0]?.n;

    it('M-I8: without the slot-key constraint, a duplicate live slot commits and the view reports I8', async () => {
      await m1.query('ALTER TABLE responsibility_slots DROP CONSTRAINT responsibility_slots_key');
      const [r1, r2] = await race(
        (c) => insertSlot(c, prog, 'salah:dup', 9),
        (c) => insertSlot(c, prog, 'salah:dup', 9),
        m1,
        m2,
      );
      expect([r1.ok, r2.ok]).toEqual([true, true]);
      expect(Number(await found('I8'))).toBeGreaterThan(0);
    });

    it('M-I9S: without the slot integrity trigger, a SINGLE slot gets two holders and the view reports I9S', async () => {
      await m1.query('ALTER TABLE shift_occurrences DISABLE TRIGGER shift_occurrences_slot_check');
      const [x, y] = [await scratchKeys(), await scratchKeys()];
      let slotId = '';
      expect(
        (
          await attempt(
            m1,
            async (c) => void (slotId = await insertSlot(c, prog, 'salah:single', 12)),
          )
        ).ok,
      ).toBe(true);
      const [r1, r2] = await race(
        (c) => insertSlotDuty(c, x, slotId),
        (c) => insertSlotDuty(c, y, slotId),
        m1,
        m2,
      );
      expect([r1.ok, r2.ok]).toEqual([true, true]);
      expect(Number(await found('I9S'))).toBeGreaterThan(0);
    });

    it('M-I9: without the slot-assignment constraint, one assignment holds a slot twice and the view reports I9', async () => {
      await m1.query(
        'ALTER TABLE shift_occurrences DROP CONSTRAINT shift_occurrences_slot_assignment_key',
      );
      await m1.query(
        'ALTER TABLE shift_occurrences DROP CONSTRAINT shift_occurrences_assignment_no_overlap',
      );
      const x = await scratchKeys();
      let slotId = '';
      expect(
        (
          await attempt(
            m1,
            async (c) => void (slotId = await insertSlot(c, prog, 'salah:joint', 13, 'JOINT')),
          )
        ).ok,
      ).toBe(true);
      const [r1, r2] = await race(
        (c) => insertSlotDuty(c, x, slotId),
        (c) => insertSlotDuty(c, x, slotId),
        m1,
        m2,
      );
      expect([r1.ok, r2.ok]).toEqual([true, true]);
      expect(Number(await found('I9'))).toBeGreaterThan(0);
    });
  });
});
