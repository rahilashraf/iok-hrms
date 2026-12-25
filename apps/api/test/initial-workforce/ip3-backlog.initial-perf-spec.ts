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
  expectNoInvariantViolations,
  failedJobRuns,
  freshDerivationOracle,
  identifyTimed,
  type InitialWorld,
  INITIAL_WORKLOAD,
  perfReport,
  personDays,
  PROPOSED_THRESHOLDS_OWNER_PENDING as P,
  SHIFT,
  SHIFT_MS,
  timed,
} from '../support/initial-workforce.js';

/**
 * IP-3, derivation backlog and daily cycle (INITIAL-DEPLOYMENT-PLAN §5.1):
 * - a backlog of 15 × 31 = 465 Person-days is derived correctly within 60 s of processing
 *   (PROPOSED, Owner pending), by the real consumer at the configured (default) batch size, each
 *   batch run as the scheduler runs it (recorded job runs). The number of scheduler ticks that
 *   takes is reported: at the default batch size (100) and interval (15 min) a backlog drains one
 *   batch per tick;
 * - one operating day (15 Persons × 4 kiosk captures) is derived by ONE scheduler tick, which
 *   completes within the job interval (15 min, the default);
 * - no job run fails; the leader lock is held by exactly one of two API instances.
 * Synthetic data only.
 */
describe('IP-3 initial workforce: derivation backlog and daily cycle (PostgreSQL)', () => {
  const report = perfReport('INITIAL-IP3');
  const { timing } = report;
  let w: InitialWorld;
  let second: INestApplication | undefined;

  beforeAll(async () => {
    report.banner();
    w = await buildInitialWorld({ label: 'b6p_ip3' });
  }, 3_600_000);

  afterAll(async () => {
    report.finish();
    await second?.close();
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
      const outcome = await w.jobs.runJob('PHYSICAL_RECOMPUTE', (onItem) =>
        w.jobs.recompute.run(onItem),
      );
      expect(outcome, 'a job run failed').not.toBeNull();
      expect(outcome!.failed).toBe(0);
      if ((outcome!.details?.claimed ?? 0) === 0) break;
      ticks++;
      processed += outcome!.processed;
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
      // Informational: at the default 15-minute interval, one batch per tick.
      impliedSchedulerMinutesAtDefaultInterval: ticks * 15,
    };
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
      'backlog of 465 Person-days [PROPOSED, Owner pending]',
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

  it('the leader lock is held by exactly one of two API instances; no job run failed', async () => {
    second = await startApp(
      testConfig({
        DATABASE_URL: w.scratch.url,
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock: w.clock },
    );
    const other = second.get(AttendanceJobsService);
    for (let round = 0; round < 3; round++) {
      await Promise.all([w.jobs.tick(), other.tick()]);
      expect([w.jobs.isLeader(), other.isLeader()].filter(Boolean)).toHaveLength(1);
      const held = await w.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = ${JOB_LEADER_LOCK.classId}::oid AND objid = ${JOB_LEADER_LOCK.key}::oid`;
      expect(held[0]!.n).toBe(1);
    }
    expect(await failedJobRuns(w.prisma)).toBe(0);
    await expectNoInvariantViolations(w.prisma);
  }, 600_000);
});
