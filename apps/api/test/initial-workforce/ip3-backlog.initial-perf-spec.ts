import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../../src/attendance-jobs/attendance-jobs.service.js';
import { JOB_LEADER_LOCK } from '../../src/attendance-jobs/job-leader.js';
import { startApp, testConfig } from '../helpers.js';
import {
  BREAK_MS,
  buildInitialWorld,
  captureTimed,
  dayTotals,
  EXISTING_THRESHOLDS as X,
  expectDefaultSchedulerSettings,
  expectNoInvariantViolations,
  failedJobRuns,
  freshDerivationOracle,
  identifyTimed,
  type InitialWorld,
  INITIAL_WORKLOAD,
  perfReport,
  personDays,
  personDaysPerSecond,
  recomputeBatch,
  schedulerSettlement,
  APPROVED_INITIAL_THRESHOLDS as P,
  SHIFT,
  SHIFT_MS,
  timed,
} from '../support/initial-workforce.js';

/**
 * IP-3, derivation backlog and daily cycle (INITIAL-DEPLOYMENT-PLAN §5.1):
 * - a backlog of 15 × 31 = 465 Person-days is derived correctly within 60 s of processing
 *   (approved by the Owner 2026-12-25), by the real consumer at the default batch size (checked),
 *   each batch run as the scheduler runs it (recorded job runs) but back to back. That is the
 *   PROCESSING time. Reported separately, NOT gated (no threshold set; Owner decision): the
 *   production SETTLEMENT delay, i.e. the batch runs needed × the default 15-minute interval
 *   (the scheduler runs one batch per tick; schedulerSettlement);
 * - one operating day (15 Persons × 4 kiosk captures) is derived by ONE scheduler tick, which
 *   completes within the job interval (15 min, the default);
 * - no job run fails; the leader lock is acquired from scratch by exactly one of two fresh API
 *   instances ticking simultaneously.
 * Synthetic data only.
 */
describe('IP-3 initial workforce: derivation backlog and daily cycle (PostgreSQL)', () => {
  const report = perfReport('INITIAL-IP3');
  const { timing } = report;
  let w: InitialWorld;
  const fresh: INestApplication[] = [];

  beforeAll(async () => {
    report.banner();
    w = await buildInitialWorld({ label: 'b6p_ip3' });
    expectDefaultSchedulerSettings(w.app);
  }, 3_600_000);

  afterAll(async () => {
    report.finish();
    for (const app of fresh) await app.close();
    await w?.close();
  });

  it('a 465 Person-day backlog is derived correctly within 60 s', async () => {
    const backlog = personDays(w.people, w.d, 32, 62);
    expect(backlog).toHaveLength(INITIAL_WORKLOAD.persons * 31);
    const before = await w.prisma.$queryRaw<{ k: string; hash: string }[]>`
      SELECT person_id || '|' || local_date AS k, encode(derivation_hash, 'hex') AS hash
      FROM attendance_days WHERE local_date BETWEEN ${w.d(32)}::date AND ${w.d(62)}::date`;
    // Re-request every Person-day (synthetic requests, as a mass trigger would write them).
    const inserted = await w.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
      SELECT gen_random_uuid(), x.p, x.d, 'RECALCULATION', ${w.clock.now()}::timestamptz
      FROM unnest(${backlog.map((x) => x.personId)}::uuid[], ${backlog.map((x) => x.date)}::date[])
        AS x(p, d)
      RETURNING id::text`;
    expect(inserted).toHaveLength(backlog.length);
    // Consumer items: one window derivation also acknowledges the requests of its neighbouring
    // days, so fewer items than requests are processed.
    let processed = 0;
    let ticks = 0;
    const started = performance.now();
    for (;;) {
      const outcome = await recomputeBatch(w.jobs);
      if ((outcome.details?.claimed ?? 0) === 0) break;
      ticks++;
      processed += outcome.processed;
    }
    const ms = performance.now() - started;
    const done = await w.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_recompute_requests
      WHERE id = ANY(${inserted.map((r) => r.id)}::uuid[]) AND processed_at IS NOT NULL`;
    expect(done[0]!.n).toBe(backlog.length);
    const pending = await w.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_recompute_requests WHERE processed_at IS NULL`;
    expect(pending[0]!.n).toBe(0);
    report.results['backlog 465 Person-days'] = {
      personDays: backlog.length,
      consumerItems: processed,
      ms: Math.round(ms),
      perSecond: Math.round((backlog.length / ms) * 1000),
      batchRuns: ticks,
    };
    report.results[
      'backlog settlement delay at the default scheduler interval (REPORTED, not gated)'
    ] = schedulerSettlement(ticks, ms);
    report.results[
      'backlog as Person-days/s (information only; >= 50/s is the full-scale target, deferred, not passed)'
    ] = personDaysPerSecond(backlog.length, ms);
    // Correct: the fresh derivation of the same evidence, the unchanged hashes and the arithmetic.
    const oracle = await freshDerivationOracle(w.prisma, backlog);
    expect(oracle.mismatches).toEqual([]);
    const after = await w.prisma.$queryRaw<{ k: string; hash: string }[]>`
      SELECT person_id || '|' || local_date AS k, encode(derivation_hash, 'hex') AS hash
      FROM attendance_days WHERE local_date BETWEEN ${w.d(32)}::date AND ${w.d(62)}::date`;
    expect(new Map(after.map((r) => [r.k, r.hash]))).toEqual(
      new Map(before.map((r) => [r.k, r.hash])),
    );
    const totals = await dayTotals(
      w.prisma,
      w.people.map((p) => p.id),
      w.d(32),
      w.d(62),
    );
    expect(totals).toHaveLength(backlog.length);
    for (const r of totals) {
      expect(r).toMatchObject({
        state: 'FULL',
        physical_ms: SHIFT_MS,
        net_unique_ms: SHIFT_MS - BREAK_MS,
        break_unpaid_ms: BREAK_MS,
      });
    }
    timing(
      'backlog of 465 Person-days, processing [approved 2026-12-25]',
      'processing',
      ms,
      P.backlog465Ms,
    );
  }, 1_800_000);

  it("one operating day's kiosk captures are derived by one scheduler tick within the interval", async () => {
    const date = w.d(63);
    const steps = [
      ['CLOCK_IN', SHIFT.start],
      ['BREAK_START', SHIFT.breakStart],
      ['BREAK_END', SHIFT.breakEnd],
      ['CLOCK_OUT', SHIFT.end],
    ] as const;
    for (const [action, hhmm] of steps) {
      w.clock.moveTo(w.at(date, hhmm));
      for (const [i, p] of w.people.entries()) {
        const k = w.kiosks[i % w.kiosks.length]!;
        const id = await identifyTimed(k, p);
        expect(id.status).toBe(200);
        expect((await captureTimed(k, id.token!, action)).res.status).toBe(201);
      }
    }
    w.clock.moveTo(w.at(date, '17:15'));
    // There is work for the tick: one pending request per Person-day of today.
    const before = await w.jobs.status();
    expect(before.physicalBacklog.pending).toBe(INITIAL_WORKLOAD.persons);
    expect(before.derivationBacklog.pending).toBe(INITIAL_WORKLOAD.persons);
    const [tickMs, leader] = await timed(() => w.jobs.tick());
    expect(leader).toBe(true);
    report.results['one scheduler tick (one operating day)'] = { ms: Math.round(tickMs) };
    const status = await w.jobs.status();
    expect(status.derivationBacklog.pending).toBe(0);
    expect(status.physicalBacklog.pending).toBe(0);
    const totals = await dayTotals(
      w.prisma,
      w.people.map((p) => p.id),
      date,
      date,
    );
    expect(totals).toHaveLength(INITIAL_WORKLOAD.persons);
    // Kiosk instants are a few milliseconds after each wall time (one per identification).
    for (const r of totals) {
      expect(r.state).toBe('FULL');
      expect(Math.abs(r.net_unique_ms - (SHIFT_MS - BREAK_MS))).toBeLessThan(60_000);
    }
    const oracle = await freshDerivationOracle(w.prisma, personDays(w.people, w.d, 63, 63));
    expect(oracle.mismatches).toEqual([]);
    timing('one tick derives one operating day', 'tick', tickMs, X.jobIntervalMs);
  }, 1_800_000);

  it('two fresh API instances ticking at once: exactly one acquires the leader lock; no job run failed', async () => {
    const held = async () =>
      (
        await w.prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND classid = ${JOB_LEADER_LOCK.classId}::oid AND objid = ${JOB_LEADER_LOCK.key}::oid`
      )[0]!.n;
    // The seeding instance led the previous tick: it gives up leadership (its shutdown path,
    // which releases the lock; the application itself stays open for the queries below).
    await w.jobs.onApplicationShutdown();
    expect(w.jobs.isLeader()).toBe(false);
    expect(await held(), 'no instance holds the leader lock before the race').toBe(0);
    const start = () =>
      startApp(
        testConfig({
          DATABASE_URL: w.scratch.url,
          RATE_LIMIT_MAX: '100000',
          TRUST_PROXY_HOPS: '1',
        }),
        { clock: w.clock },
      ).then((app) => {
        fresh.push(app);
        return app.get(AttendanceJobsService);
      });
    const [a, b] = await Promise.all([start(), start()]);
    // Neither fresh instance has tried yet: acquisition is from scratch, simultaneously.
    expect([a.isLeader(), b.isLeader()]).toEqual([false, false]);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const race = Promise.all([barrier.then(() => a.tick()), barrier.then(() => b.tick())]);
    release();
    const leaders = await race;
    expect(leaders.filter(Boolean), 'exactly one tick reports leadership').toHaveLength(1);
    expect([a.isLeader(), b.isLeader()].filter(Boolean)).toHaveLength(1);
    expect(await held()).toBe(1);
    // Further simultaneous ticks keep exactly one leader.
    for (let round = 0; round < 2; round++) {
      await Promise.all([a.tick(), b.tick()]);
      expect([a.isLeader(), b.isLeader()].filter(Boolean)).toHaveLength(1);
      expect(await held()).toBe(1);
    }
    expect(await failedJobRuns(w.prisma)).toBe(0);
    await expectNoInvariantViolations(w.prisma);
  }, 600_000);
});
