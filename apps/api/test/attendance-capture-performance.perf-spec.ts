import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
  kioskIdentifyResponseSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './support/kiosk.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 4.3A performance evidence (TEST-AND-ACCEPTANCE §3; CONCURRENCY §3):
 * - `POST /kiosk/actions` p50 ≤ 150 ms, p95 ≤ 400 ms for each capture action on its own;
 * - a burst of 10 concurrent clock-ins (different Persons): all complete within 1.5 s, none fail.
 *   A kiosk holds one interaction at a time (a new identification supersedes the device's previous
 *   token), so ten simultaneous captures need ten kiosks;
 * - the capture transaction holds the Person lock for 15 ms or less at p95.
 * The identify call that issues each token is not part of the measured action. Synthetic data only.
 */
describe('attendance capture performance (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 5, 1, 12, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let owner: Actor;
  let w: ReturnType<typeof workClient>;
  let holder: pg.Client;
  const kiosks: TestKiosk[] = [];
  const people: { id: string; number: string; pin: string }[] = [];
  const d = (n: number) => addDays('2027-06-01', n);
  const call = (actor: Actor) => w.call.bind(null, actor);
  const pct = (v: number[], p: number) =>
    [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;
  const report: Record<string, { p50: number; p95: number; max: number; n: number }> = {};
  const record = (name: string, v: number[]) => {
    report[name] = {
      p50: Math.round(pct(v, 0.5) * 10) / 10,
      p95: Math.round(pct(v, 0.95) * 10) / 10,
      max: Math.round(Math.max(...v) * 10) / 10,
      n: v.length,
    };
  };
  const timed = async <T>(f: () => Promise<T>): Promise<[number, T]> => {
    const t = performance.now();
    const r = await f();
    return [performance.now() - t, r];
  };
  async function token(k: TestKiosk, p: { number: string; pin: string }): Promise<string> {
    const res = await k.identify(p.number, p.pin);
    expect(res.status).toBe(200);
    return kioskIdentifyResponseSchema.parse(res.body).interactionToken;
  }
  /** One signed capture whose nonce is fetched before the timer starts. */
  async function measured(
    k: TestKiosk,
    t: string,
    action: string,
    key: string = randomUUID(),
  ): Promise<[number, request.Response]> {
    const n = await k.nonce();
    const prepared = await k.prepareSigned(
      'post',
      KIOSK_ROUTES.actions,
      { idempotencyKey: key, action },
      n,
      { interaction: t },
    );
    return timed(() => prepared.fire());
  }
  async function waiting(n = 1): Promise<void> {
    for (let i = 0; i < 400; i++) {
      await holder.query('SELECT pg_stat_clear_snapshot()');
      const r = await holder.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (Number(r.rows[0]?.n) >= n) return;
      await new Promise((r2) => setTimeout(r2, 5));
    }
    throw new Error(`expected ${n} waiting request(s)`);
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('captureperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        RATE_LIMIT_MAX: '100000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock },
    );
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    const location = await w.location(owner);
    const program = await w.program(owner, `Perf ${w.letters()}`);
    const position = await w.position(owner, `Perf ${w.letters()}`);
    const rules = {
      rounding: 'NONE',
      approval: { required: true, blockingExceptionTypes: [] },
      corrections: { employeeRequestsEnabled: false },
      recordingMethods: ['KIOSK'],
      kioskActions: ['CLOCK', 'BREAK'],
      timed: {
        graceLateMinutes: null,
        graceEarlyDepartureMinutes: null,
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
      session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
    } satisfies AttendancePolicyRules;
    const policy = (
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Perf ${w.letters()}`,
          reason: 'Synthetic',
          revision: { mode: 'TIMED', rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      )
    ).body as { id: string };
    await call(owner)(
      'post',
      '/attendance/policy-bindings',
      { policyId: policy.id, level: 'ORGANIZATION', effectiveFrom: d(1), reason: 'Synthetic' },
      randomUUID(),
    );
    clock.advance(2 * 86_400_000);
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    for (let i = 0; i < 10; i++) {
      const created = createKioskDeviceResponseSchema.parse(
        (
          await call(owner)(
            'post',
            '/attendance/kiosks',
            {
              name: `Perf kiosk ${i} ${randomUUID().slice(0, 6)}`,
              workLocationId: location,
              permittedActions: ['CLOCK', 'BREAK'],
            },
            randomUUID(),
          )
        ).body,
      );
      const key = await newKioskKey();
      expect(
        (
          await enrollRequest(app, created.enrollmentCode, key, {
            'x-forwarded-for': `198.51.100.${i + 1}`,
          })
        ).status,
      ).toBe(200);
      const k = new TestKiosk(app, created.device.id, key, 1);
      k.tick = () => clock.advance(1);
      kiosks.push(k);
    }
    for (let i = 0; i < 40; i++) {
      const id = await w.person(owner);
      const eng = await w.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: program,
        startDate: d(-60),
      });
      const number = attendanceIdentitySchema.parse(
        (await call(owner)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }))
          .body,
      ).attendanceNumber as string;
      const pin = issuePinResponseSchema.parse(
        (
          await call(owner)(
            'post',
            `/attendance/identities/${id}/pin`,
            { reason: 'Synthetic' },
            randomUUID(),
          )
        ).body,
      ).pin;
      people.push({ id, number, pin });
    }
    holder = await connect(scratch.url);
  }, 900_000);

  afterAll(async () => {
    process.stdout.write(`CAPTURE-PERF ${JSON.stringify(report)}\n`);
    await holder?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('each capture action meets p50 ≤ 150 ms and p95 ≤ 400 ms on its own', async () => {
    const series: Record<string, number[]> = {
      CLOCK_IN: [],
      BREAK_START: [],
      BREAK_END: [],
      CLOCK_OUT: [],
      'replay (stored response)': [],
    };
    for (let i = 0; i < 30; i++) {
      const p = people[i]!;
      const k = kiosks[i % kiosks.length]!;
      const t1 = await token(k, p);
      const key = randomUUID();
      const [ms, res] = await measured(k, t1, 'CLOCK_IN', key);
      expect(res.status).toBe(201);
      series.CLOCK_IN!.push(ms);
      const [replayMs, replay] = await measured(k, t1, 'CLOCK_IN', key);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      series['replay (stored response)']!.push(replayMs);
      clock.advance(1_000);
      for (const action of ['BREAK_START', 'BREAK_END'] as const) {
        clock.advance(1_000);
        const [m, r] = await measured(k, t1, action);
        expect(r.status, `${action} ${r.text.slice(0, 200)}`).toBe(201);
        series[action]!.push(m);
      }
      // A token allows three actions; the clock-out uses a second interaction.
      clock.advance(1_000);
      const [m, r] = await measured(k, await token(k, p), 'CLOCK_OUT');
      expect(r.status, `CLOCK_OUT ${r.text.slice(0, 200)}`).toBe(201);
      series.CLOCK_OUT!.push(m);
    }
    for (const [name, v] of Object.entries(series)) record(`POST /kiosk/actions ${name}`, v);
    for (const [name, v] of Object.entries(series)) {
      expect(pct(v, 0.5), `${name} p50`).toBeLessThanOrEqual(150);
      expect(pct(v, 0.95), `${name} p95`).toBeLessThanOrEqual(400);
    }
  }, 600_000);

  it('a burst of 10 concurrent clock-ins on 10 kiosks: all complete within 1.5 s and none fail', async () => {
    const all: number[] = [];
    const walls: number[] = [];
    for (let round = 0; round < 3; round++) {
      // Fresh Persons per round; every token, nonce and signature is prepared before the barrier.
      const prepared: { fire: () => Promise<request.Response> }[] = [];
      const group = people.slice(round * 10, round * 10 + 10);
      // Every Person clocked out in the previous test, so CLOCK_IN is valid for each one.
      for (let i = 0; i < 10; i++) {
        const k = kiosks[i % kiosks.length]!;
        const t = await token(k, group[i]!);
        const n = await k.nonce();
        prepared.push(
          await k.prepareSigned(
            'post',
            KIOSK_ROUTES.actions,
            { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
            n,
            { interaction: t },
          ),
        );
      }
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const jobs = prepared.map(async (r) => {
        await barrier;
        return timed(() => r.fire());
      });
      const start = performance.now();
      release();
      const results = await Promise.all(jobs);
      walls.push(performance.now() - start);
      for (const [ms, res] of results) {
        expect(res.status, res.text.slice(0, 200)).toBe(201);
        all.push(ms);
      }
      // Clock everyone out again for the next measurements.
      clock.advance(60_000);
      for (let i = 0; i < 10; i++) {
        const k = kiosks[i % kiosks.length]!;
        expect((await k.capture(await token(k, group[i]!), 'CLOCK_OUT')).status).toBe(201);
      }
    }
    record('burst: each of 10 concurrent CLOCK_IN', all);
    record('burst: whole round of 10 (wall clock)', walls);
    expect(Math.max(...walls)).toBeLessThanOrEqual(1_500);
  }, 600_000);

  it('the capture transaction holds the Person lock for 15 ms or less at p95', async () => {
    // A raw connection holds the Person row, the capture queues behind it (everything before the
    // Person lock is done), then the holder releases and immediately queues again: its wait is
    // the time the capture held the Person lock until its commit.
    const hold: number[] = [];
    for (let i = 0; i < 30; i++) {
      const p = people[i]!;
      const k = kiosks[i % kiosks.length]!;
      const t = await token(k, p);
      const n = await k.nonce();
      const prepared = await k.prepareSigned(
        'post',
        KIOSK_ROUTES.actions,
        { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
        n,
        { interaction: t },
      );
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [p.id]);
      const fired = prepared.fire();
      await waiting(1);
      await holder.query('COMMIT');
      await holder.query('BEGIN');
      const t0 = performance.now();
      await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [p.id]);
      hold.push(performance.now() - t0);
      await holder.query('COMMIT');
      expect((await fired).status).toBe(201);
      clock.advance(60_000);
      expect((await k.capture(await token(k, p), 'CLOCK_OUT')).status).toBe(201);
    }
    record('Person lock hold (capture CLOCK_IN, lock to commit)', hold);
    expect(pct(hold, 0.95)).toBeLessThanOrEqual(15);
  }, 600_000);
});
