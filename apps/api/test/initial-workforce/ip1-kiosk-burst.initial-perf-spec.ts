import { randomUUID } from 'node:crypto';
import { KIOSK_ROUTES, kioskCaptureResponseSchema, problemDetailsSchema } from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from '../support/schedule-sql.js';
import {
  buildInitialWorld,
  captureTimed,
  EXISTING_THRESHOLDS as X,
  expectNoInvariantViolations,
  identifyTimed,
  type InitialWorld,
  INITIAL_WORKLOAD,
  perfReport,
  pct,
  type WorkforcePerson,
} from '../support/initial-workforce.js';
import type { TestKiosk } from '../support/kiosk.js';

/**
 * IP-1, simultaneous kiosk use (INITIAL-DEPLOYMENT-PLAN §5.1; initial workload: 15 Persons, 3
 * kiosks, 2 Programs, 62 days of history). Existing thresholds, not relaxed:
 * - identify p50 ≤ 250 ms, p95 ≤ 600 ms; capture action p50 ≤ 150 ms, p95 ≤ 400 ms;
 * - capture Person-lock hold p95 ≤ 15 ms (the attendance-capture-performance method);
 * - a shift-start (and shift-end) burst of all 15 Persons, 5 per kiosk back to back on each kiosk
 *   and concurrent across the 3 kiosks, completes within 1.5 s. Two walls are recorded per burst
 *   and BOTH are gated at 1.5 s (max over the 6 bursts):
 *   - captures only (the EXISTING bound's meaning, attendance-capture-performance.perf-spec.ts
 *     burst test: identifications, nonces and signatures prepared before the timer). A kiosk
 *     holds one interaction at a time (kiosk-identify.service.ts), so the 5 identifications of a
 *     kiosk cannot be prepared ahead; the captures-only wall is therefore the critical path of
 *     the captures: the largest per-kiosk sum of capture latencies;
 *   - the full interaction, INCLUDING each identification and nonce (the stricter reading of
 *     "the whole 15-capture burst", approved by the Owner 2026-12-25);
 * - every capture recorded exactly once, no 5xx, no lock or serialization timeout;
 * - adversarial cases (same Person at two kiosks at once, a double tap, a Retry after an
 *   uncertain outcome) each record exactly one event per intended action.
 * Per-request latencies exclude the nonce fetch (as in the existing specs). Synthetic data only.
 */
describe('IP-1 initial workforce: simultaneous kiosk use (PostgreSQL)', () => {
  const report = perfReport('INITIAL-IP1');
  const { timing } = report;
  let w: InitialWorld;
  let holder: pg.Client;
  const identifyMs: number[] = [];
  const actionMs: number[] = [];
  const statuses: number[] = [];

  async function kioskEvents(personId: string, date: string, type: string): Promise<number> {
    const rows = await w.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_events
      WHERE person_id = ${personId}::uuid AND local_date = ${date}::date
        AND type::text = ${type} AND source = 'KIOSK'`;
    return rows[0]!.n;
  }

  /**
   * All 15 Persons, 5 per kiosk: sequential per kiosk, concurrent across kiosks. Returns the full
   * wall (identification included) and the captures-only wall (the largest per-kiosk sum of
   * capture latencies).
   */
  async function burst(
    action: 'CLOCK_IN' | 'CLOCK_OUT',
  ): Promise<{ full: number; capturesOnly: number }> {
    const lanes = w.kiosks.map((k, i) => ({
      k,
      persons: w.people.filter((_, j) => j % INITIAL_WORKLOAD.kiosks === i),
    }));
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const laneCaptureMs = lanes.map(() => 0);
    const run = lanes.map(async ({ k, persons }, lane) => {
      await barrier;
      for (const p of persons) {
        const id = await identifyTimed(k, p);
        statuses.push(id.status);
        expect(id.status, 'identify').toBe(200);
        identifyMs.push(id.ms);
        const cap = await captureTimed(k, id.token!, action);
        statuses.push(cap.res.status);
        expect(cap.res.status, `${action} ${cap.res.text.slice(0, 200)}`).toBe(201);
        actionMs.push(cap.ms);
        laneCaptureMs[lane]! += cap.ms;
      }
    });
    const start = performance.now();
    release();
    await Promise.all(run);
    return { full: performance.now() - start, capturesOnly: Math.max(...laneCaptureMs) };
  }

  beforeAll(async () => {
    report.banner();
    w = await buildInitialWorld({ label: 'b6p_ip1' });
    holder = await connect(w.scratch.url);
  }, 3_600_000);

  afterAll(async () => {
    report.finish();
    await holder?.end();
    await w?.close();
  });

  it('shift-start and shift-end bursts: 15 Persons on 3 kiosks, each capture exactly once', async () => {
    const walls: number[] = [];
    const captureWalls: number[] = [];
    // Three operating days (days 63–65), a shift-start and a shift-end burst each.
    for (let day = 63; day <= 65; day++) {
      const date = w.d(day);
      for (const [hhmm, action] of [
        ['08:55', 'CLOCK_IN'],
        ['17:02', 'CLOCK_OUT'],
      ] as const) {
        w.clock.moveTo(w.at(date, hhmm));
        const b = await burst(action);
        walls.push(b.full);
        captureWalls.push(b.capturesOnly);
      }
      for (const p of w.people) {
        expect(await kioskEvents(p.id, date, 'CLOCK_IN'), `${date} CLOCK_IN`).toBe(1);
        expect(await kioskEvents(p.id, date, 'CLOCK_OUT'), `${date} CLOCK_OUT`).toBe(1);
      }
      const sessions = await w.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM timed_sessions
        WHERE local_date = ${date}::date AND status = 'CLOSED'`;
      expect(sessions[0]!.n).toBe(INITIAL_WORKLOAD.persons);
    }
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
    // 6 bursts: the gate is the maximum of 6 walls (no percentile).
    report.record(
      'burst wall: captures only [existing bound] (max per-kiosk capture sum)',
      captureWalls,
    );
    report.record(
      'burst wall: full interaction incl. identification [approved stricter reading]',
      walls,
    );
    report.record('POST /kiosk/identify (in bursts)', identifyMs);
    report.record('POST /kiosk/actions CLOCK_IN/CLOCK_OUT (in bursts)', actionMs);
    timing(
      'burst of 15 on 3 kiosks, captures only [existing]',
      'max wall',
      Math.max(...captureWalls),
      X.burstWallMs,
    );
    timing(
      'burst of 15 on 3 kiosks, incl. identification [approved stricter reading]',
      'max wall',
      Math.max(...walls),
      X.burstWallMs,
    );
    timing('identify (bursts)', 'p50', pct(identifyMs, 0.5), X.identifyP50Ms);
    timing('identify (bursts)', 'p95', pct(identifyMs, 0.95), X.identifyP95Ms);
    timing('capture action (bursts)', 'p50', pct(actionMs, 0.5), X.actionP50Ms);
    timing('capture action (bursts)', 'p95', pct(actionMs, 0.95), X.actionP95Ms);
  }, 1_800_000);

  it('the capture transaction holds the Person lock for 15 ms or less at p95', async () => {
    // The attendance-capture-performance method: a raw connection holds the Person row, the
    // capture queues behind it, the holder releases and queues again; its wait is the time the
    // capture held the Person lock until its commit.
    async function waiting(): Promise<void> {
      for (let i = 0; i < 400; i++) {
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const r = await holder.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (Number(r.rows[0]?.n) >= 1) return;
        await new Promise((r2) => setTimeout(r2, 5));
      }
      throw new Error('expected a waiting capture');
    }
    const hold: number[] = [];
    for (const day of [66, 67]) {
      const date = w.d(day);
      w.clock.moveTo(w.at(date, '08:58'));
      for (const [i, p] of w.people.entries()) {
        const k = w.kiosks[i % w.kiosks.length]!;
        const id = await identifyTimed(k, p);
        expect(id.status).toBe(200);
        const n = await k.nonce();
        const prepared = await k.prepareSigned(
          'post',
          KIOSK_ROUTES.actions,
          { idempotencyKey: randomUUID(), action: 'CLOCK_IN' },
          n,
          { interaction: id.token! },
        );
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [p.id]);
        const fired = prepared.fire();
        await waiting();
        await holder.query('COMMIT');
        await holder.query('BEGIN');
        const t0 = performance.now();
        await holder.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [p.id]);
        hold.push(performance.now() - t0);
        await holder.query('COMMIT');
        expect((await fired).status).toBe(201);
      }
      w.clock.moveTo(w.at(date, '17:01'));
      for (const [i, p] of w.people.entries()) {
        const k = w.kiosks[i % w.kiosks.length]!;
        const id = await identifyTimed(k, p);
        expect((await captureTimed(k, id.token!, 'CLOCK_OUT')).res.status).toBe(201);
      }
    }
    // n = 30: the p95 is the 29th of 30 sorted values (pct: index floor(30 × 0.95) = 28).
    report.record('Person lock hold (capture CLOCK_IN, lock to commit)', hold);
    timing('capture Person-lock hold', 'p95', pct(hold, 0.95), X.lockHoldP95Ms);
  }, 1_800_000);

  it('adversarial cases record exactly one event per intended action', async () => {
    const date = w.d(68);
    w.clock.moveTo(w.at(date, '08:57'));
    const [k0, k1, k2] = w.kiosks as [TestKiosk, TestKiosk, TestKiosk];
    const [pA, pB, pC, pD] = w.people as [
      WorkforcePerson,
      WorkforcePerson,
      WorkforcePerson,
      WorkforcePerson,
    ];
    const prepare = async (k: TestKiosk, token: string, action: string, key = randomUUID()) =>
      k.prepareSigned(
        'post',
        KIOSK_ROUTES.actions,
        { idempotencyKey: key, action },
        await k.nonce(),
        {
          interaction: token,
        },
      );
    const code = (res: request.Response) => problemDetailsSchema.parse(JSON.parse(res.text)).code;
    const token = async (k: TestKiosk, p: WorkforcePerson) => {
      const id = await identifyTimed(k, p);
      expect(id.status).toBe(200);
      return id.token!;
    };

    // 1. The same Person at two kiosks at once: one clock-in is recorded, the other is refused.
    {
      const a = await prepare(k0, await token(k0, pA), 'CLOCK_IN');
      const b = await prepare(k1, await token(k1, pA), 'CLOCK_IN');
      const results = await Promise.all([a.fire(), b.fire()]);
      const sorted = results.map((r) => r.status).sort();
      expect(sorted, results.map((r) => r.text.slice(0, 200)).join(' | ')).toEqual([201, 409]);
      expect(code(results.find((r) => r.status === 409)!)).toBe('ALREADY_CLOCKED_IN');
      expect(await kioskEvents(pA.id, date, 'CLOCK_IN')).toBe(1);
    }
    // 2a. A double tap (the same request, the same idempotency key, twice at once): one event;
    // the second response is the stored one, replayed.
    {
      const tk = await token(k2, pB);
      const key = randomUUID();
      const first = await prepare(k2, tk, 'CLOCK_IN', key);
      const second = await prepare(k2, tk, 'CLOCK_IN', key);
      const results = await Promise.all([first.fire(), second.fire()]);
      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect(results.filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(1);
      const ids = results.map((r) => kioskCaptureResponseSchema.parse(r.body).eventId);
      expect(ids[0]).toBe(ids[1]);
      expect(await kioskEvents(pB.id, date, 'CLOCK_IN')).toBe(1);
    }
    // 2b. A double tap that generates a second key: the second is refused, one event.
    {
      const tk = await token(k1, pC);
      const results = await Promise.all([
        (await prepare(k1, tk, 'CLOCK_IN')).fire(),
        (await prepare(k1, tk, 'CLOCK_IN')).fire(),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await kioskEvents(pC.id, date, 'CLOCK_IN')).toBe(1);
    }
    // 3. Retry after "Not confirmed": the response is lost, the kiosk retries with the same key
    // (new nonce): the stored response is replayed, nothing else is written.
    {
      const tk = await token(k0, pD);
      const key = randomUUID();
      const lost = await (await prepare(k0, tk, 'CLOCK_IN', key)).fire();
      expect(lost.status).toBe(201);
      const retry = await (await prepare(k0, tk, 'CLOCK_IN', key)).fire();
      expect(retry.status).toBe(201);
      expect(retry.headers['idempotency-replayed']).toBe('true');
      expect(kioskCaptureResponseSchema.parse(retry.body).eventId).toBe(
        kioskCaptureResponseSchema.parse(lost.body).eventId,
      );
      expect(await kioskEvents(pD.id, date, 'CLOCK_IN')).toBe(1);
    }
    // The same Person at two kiosks at shift end: one clock-out.
    {
      w.clock.moveTo(w.at(date, '17:01'));
      const a = await prepare(k0, await token(k0, pA), 'CLOCK_OUT');
      const b = await prepare(k1, await token(k1, pA), 'CLOCK_OUT');
      const results = await Promise.all([a.fire(), b.fire()]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(code(results.find((r) => r.status === 409)!)).toBe('NOT_CLOCKED_IN');
      expect(await kioskEvents(pA.id, date, 'CLOCK_OUT')).toBe(1);
    }
    // Every idempotency key recorded at most once; every event of the day is accounted for.
    const dup = await w.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT idempotency_scope, idempotency_key FROM attendance_events
        WHERE idempotency_key IS NOT NULL
        GROUP BY 1, 2 HAVING count(*) > 1) x`;
    expect(dup[0]!.n).toBe(0);
    const day = await w.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_events
      WHERE local_date = ${date}::date AND source = 'KIOSK'`;
    expect(day[0]!.n).toBe(5); // four clock-ins and one clock-out
    await w.jobs.runAll();
    await expectNoInvariantViolations(w.prisma);
  }, 600_000);
});
