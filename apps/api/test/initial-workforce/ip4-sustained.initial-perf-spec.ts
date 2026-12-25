import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  attendanceApprovalListSchema,
  attendanceApprovalResultSchema,
  attendanceDayViewSchema,
  attendanceRecalculationPreviewSchema,
  attendanceRecalculationSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../../src/attendance-jobs/attendance-jobs.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { startApp, testConfig } from '../helpers.js';
import type { Actor } from '../support/access.js';
import { signIn } from '../support/identity.js';
import {
  buildInitialWorld,
  captureTimed,
  EXISTING_THRESHOLDS as X,
  expectNoInvariantViolations,
  failedJobRuns,
  identifyTimed,
  type InitialWorld,
  MIN,
  perfReport,
  pct,
  PROPOSED_THRESHOLDS_OWNER_PENDING as P,
  timed,
  timedRules,
  type WorkforcePerson,
} from '../support/initial-workforce.js';
import { TestKiosk } from '../support/kiosk.js';
import { connect } from '../support/schedule-sql.js';
import { timetableClient } from '../support/timetable.js';

/** The run length in minutes: 120 (2 hours) for a reference run; a few minutes for a smoke. */
const DURATION_MIN = Number(process.env.IOK_PERF_SUSTAINED_MINUTES ?? '120');
if (!Number.isFinite(DURATION_MIN) || DURATION_MIN < 1 || DURATION_MIN > 600) {
  throw new Error('IOK_PERF_SUSTAINED_MINUTES must be a number of minutes between 1 and 600');
}
/** The acceptance run is at least 2 hours (INITIAL-DEPLOYMENT-PLAN §5.1 IP-4). */
const ACCEPTANCE_MIN = 120;
const DURATION_MS = DURATION_MIN * MIN;
const acceptanceLength = DURATION_MIN >= ACCEPTANCE_MIN;
/** First and last windows for the drift and stability checks: 15 minutes (a quarter of a short run). */
const WINDOW_MS = Math.min(15 * MIN, DURATION_MS / 4);
/**
 * Load: three times the expected initial peak. Assumption (Owner PENDING): the expected initial
 * peak is the shift start, 15 kiosk interactions within 5 minutes (3 a minute). Three times that
 * is 9 a minute: each of the 3 kiosks performs one identification and one capture every 20 s.
 */
const KIOSK_CYCLE_MS = 20_000;
/** Each of the 2 supervisors reads the day list, a timesheet and one day detail every 30 s. */
const SUPERVISOR_CYCLE_MS = 30_000;
const SAMPLE_MS = 10_000;
const LOCK_SAMPLE_MS = 250;

/**
 * IP-4, sustained operational workload (INITIAL-DEPLOYMENT-PLAN §5.1). A continuous run
 * (IOK_PERF_SUSTAINED_MINUTES, default 120) at three times the expected initial peak, on a fresh
 * API instance whose background jobs run on their real scheduler at the minimum interval (60 s),
 * with the clock following real time: captures on 3 kiosks, the day list, timesheet and day-detail
 * reads of 2 Program supervisors, one recalculation (Program B, 434 historical Person-days plus today's) and an approval
 * cycle (Program A, one week).
 *
 * Pass criteria: day-read p95 ≤ 300 ms and the IP-1 kiosk thresholds (existing); p95 of the last
 * window at most 20% above the first (PROPOSED, Owner pending); database connections and API
 * heap flat (PROPOSED measurable form, Owner pending); 0 failed jobs, 0 errors, and no sampled
 * lock wait above the 15 ms lock-hold threshold. A run shorter than 2 hours is a functional smoke,
 * never IP-4 acceptance.
 */
describe('IP-4 initial workforce: sustained operational workload (PostgreSQL)', () => {
  const report = perfReport('INITIAL-IP4');
  const { timing } = report;
  let w: InitialWorld;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let sampler: pg.Client;
  let t: ReturnType<typeof timetableClient>;
  let kiosks: TestKiosk[] = [];

  beforeAll(async () => {
    report.banner();
    if (DURATION_MIN < ACCEPTANCE_MIN) {
      process.stdout.write(
        `INITIAL-IP4: SHORT RUN (${DURATION_MIN} min): a functional smoke, not IP-4 acceptance (${ACCEPTANCE_MIN} min).\n`,
      );
    }
    w = await buildInitialWorld({ label: 'b6p_ip4' });
    // A fresh API instance with the job scheduler on, at the minimum interval; the seeding
    // instance is closed (its database is kept until the end).
    await w.app.close();
    app = await startApp(
      testConfig({
        DATABASE_URL: w.scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
        ATTENDANCE_JOBS_ENABLED: 'true',
        ATTENDANCE_JOBS_INTERVAL_MS: '60000',
      }),
      { clock: w.clock },
    );
    prisma = app.get(PrismaService);
    jobs = app.get(AttendanceJobsService);
    t = timetableClient(app);
    kiosks = w.kiosks.map((k) => {
      const next = new TestKiosk(app, k.deviceId, k.key, k.credentialVersion);
      next.tick = () => w.clock.advance(1);
      return next;
    });
    sampler = await connect(w.scratch.url);
    w.clock.moveTo(w.at(w.d(63), '07:00'));
    w.clock.follow();
  }, 3_600_000);

  afterAll(async () => {
    report.finish();
    await sampler?.end();
    await app?.close();
    await w?.scratch.drop();
  });

  it(
    `runs ${DURATION_MIN} min at 3× the initial peak with jobs, reads, a recalculation and an approval cycle: no errors, no drift`,
    async () => {
      const t0 = performance.now();
      const elapsed = () => performance.now() - t0;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
      const errors: string[] = [];
      type Sample = { at: number; ms: number };
      const series = {
        identify: [] as Sample[],
        action: [] as Sample[],
        dayRead: [] as Sample[],
        dayList: [] as Sample[],
        timesheets: [] as Sample[],
      };
      const resources: { at: number; connections: number; heap: number; rss: number }[] = [];
      const lockWaits: number[] = [];
      const paused = new Set<number>();
      const call = (a: Actor) => t.call.bind(null, a);
      const actors = new Map<string, { actor: Actor; at: number }>();
      async function fresh(a: Actor): Promise<Actor> {
        const known = actors.get(a.user.id);
        if (known && w.clock.now().getTime() - known.at < 10 * MIN) return known.actor;
        const actor = { user: a.user, session: await signIn(app, a.user) };
        actors.set(a.user.id, { actor, at: w.clock.now().getTime() });
        return actor;
      }
      const ownerActor = { user: w.ownerUser } as Actor;
      const fail = (what: string, status: number, text: string) =>
        errors.push(`${Math.round(elapsed() / 1000)}s ${what}: ${status} ${text.slice(0, 200)}`);

      // Warm-up (unmeasured): one interaction per kiosk and one of each read.
      const NEXT = {
        CLOCK_IN: 'BREAK_START',
        BREAK_START: 'BREAK_END',
        BREAK_END: 'CLOCK_OUT',
        CLOCK_OUT: 'CLOCK_IN',
      } as const;
      const next = new Map<string, keyof typeof NEXT>(w.people.map((p) => [p.id, 'CLOCK_IN']));
      async function interact(k: TestKiosk, p: WorkforcePerson, measure: boolean) {
        const id = await identifyTimed(k, p);
        if (id.status !== 200) return fail('identify', id.status, '');
        const action = next.get(p.id)!;
        const cap = await captureTimed(k, id.token!, action);
        if (cap.res.status !== 201) return fail(action, cap.res.status, cap.res.text);
        next.set(p.id, NEXT[action]);
        if (measure) {
          series.identify.push({ at: elapsed(), ms: id.ms });
          series.action.push({ at: elapsed(), ms: cap.ms });
        }
      }
      const history = w.d(60);
      async function reads(i: 0 | 1, measure: boolean) {
        const sup = await fresh(w.supervisors[i]);
        const programId = w.programs[i];
        const person = w.people.filter((p) => p.program === i)[0]!;
        const today = w.today();
        const steps: [keyof typeof series, string][] = [
          ['dayList', `/attendance/day?date=${today}&programId=${programId}`],
          [
            'timesheets',
            `/attendance/timesheets?programId=${programId}&from=${w.d(56)}&to=${w.d(62)}`,
          ],
          ['dayRead', `/attendance/people/${person.id}/day?date=${history}`],
        ];
        for (const [name, path] of steps) {
          const [ms, res] = await timed(() => call(sup)('get', path));
          if (res.status !== 200) {
            fail(name, res.status, res.text);
            continue;
          }
          if (name === 'dayRead') attendanceDayViewSchema.parse(res.body);
          if (measure) series[name].push({ at: elapsed(), ms });
        }
      }
      for (const [i, k] of kiosks.entries()) await interact(k, w.people[i]!, false);
      await reads(0, false);
      await reads(1, false);

      const end = DURATION_MS;
      const kioskLanes = kiosks.map(async (k, i) => {
        const mine = w.people.filter((_, j) => j % kiosks.length === i);
        let n = 0;
        // Stagger the lanes across the cycle.
        await sleep((KIOSK_CYCLE_MS / kiosks.length) * i);
        while (elapsed() < end) {
          const started = elapsed();
          const candidates = mine.filter((p) => !paused.has(p.program));
          if (candidates.length > 0) {
            await interact(k, candidates[n++ % candidates.length]!, true).catch((e: unknown) =>
              errors.push(`kiosk ${i}: ${String(e)}`),
            );
          }
          await sleep(KIOSK_CYCLE_MS - (elapsed() - started));
        }
      });
      const supervisorLanes = ([0, 1] as const).map(async (i) => {
        await sleep((SUPERVISOR_CYCLE_MS / 2) * i);
        while (elapsed() < end) {
          const started = elapsed();
          await reads(i, true).catch((e: unknown) => errors.push(`reads ${i}: ${String(e)}`));
          await sleep(SUPERVISOR_CYCLE_MS - (elapsed() - started));
        }
      });
      const resourceSampler = (async () => {
        while (elapsed() < end) {
          const r = await sampler.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`,
          );
          const mem = process.memoryUsage();
          resources.push({
            at: elapsed(),
            connections: r.rows[0]!.n,
            heap: mem.heapUsed,
            rss: mem.rss,
          });
          await sleep(SAMPLE_MS);
        }
      })();
      const lockSampler = (async () => {
        const own = await connect(w.scratch.url);
        try {
          while (elapsed() < end) {
            const r = await own.query<{ ms: number | null }>(
              `SELECT max(extract(epoch FROM clock_timestamp() - l.waitstart) * 1000)::float8 AS ms
             FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
             WHERE NOT l.granted AND a.datname = current_database() AND l.waitstart IS NOT NULL`,
            );
            const ms = r.rows[0]?.ms;
            if (ms !== null && ms !== undefined) lockWaits.push(ms);
            await sleep(LOCK_SAMPLE_MS);
          }
        } finally {
          await own.end();
        }
      })();
      const recalculation = (async () => {
        await sleep(DURATION_MS * 0.4);
        // Program B's kiosk use pauses for the preview and commit (a capture by a covered Person in
        // between would make the commit stale, by design).
        paused.add(1);
        try {
          const owner = await fresh(ownerActor);
          const policy = await call(owner)('get', `/attendance/policies/${w.policies[1]}`);
          const proposal = {
            policyId: w.policies[1],
            version: (policy.body as { version: number }).version,
            mode: 'TIMED',
            rules: timedRules('PAID'),
            effectiveFrom: w.d(2),
            reason: 'Synthetic: breaks become paid',
          };
          for (let attempt = 1; attempt <= 3; attempt++) {
            const [pMs, pRes] = await timed(() =>
              call(owner)('post', '/attendance/recalculations/preview', proposal),
            );
            if (pRes.status !== 200) return fail('recalculation preview', pRes.status, pRes.text);
            const preview = attendanceRecalculationPreviewSchema.parse(pRes.body);
            const [cMs, cRes] = await timed(() =>
              call(owner)(
                'post',
                '/attendance/recalculations',
                { ...proposal, previewToken: preview.previewToken, counts: preview.counts },
                randomUUID(),
              ),
            );
            report.results[`recalculation attempt ${attempt}`] = {
              previewMs: Math.round(pMs),
              commitMs: Math.round(cMs),
              status: cRes.status,
              affectedPersonDays: preview.counts.affectedPersonDays,
            };
            if (cRes.status === 201) {
              report.results['recalculation id'] = attendanceRecalculationSchema.parse(
                cRes.body,
              ).id;
              return;
            }
            const code = problemDetailsSchema.safeParse(JSON.parse(cRes.text)).data?.code;
            if (code !== 'RECALCULATION_PREVIEW_STALE') {
              return fail('recalculation commit', cRes.status, cRes.text);
            }
          }
          fail('recalculation commit', 409, 'stale three times');
        } finally {
          paused.delete(1);
        }
      })().catch((e: unknown) => errors.push(`recalculation: ${String(e)}`));
      /**
       * The supervisor approves every PENDING day of Program A's last history week. A day whose
       * Person-day awaits recomputation (for example the day before a capture of today) is
       * refused as ATTENDANCE_RECOMPUTE_PENDING, by design: the supervisor retries it later.
       */
      const approveWeek = async (pass: string): Promise<string[]> => {
        const sup = await fresh(w.supervisors[0]);
        const q = `from=${w.d(56)}&to=${w.d(62)}&programId=${w.programs[0]}&status=PENDING&limit=100`;
        const list = await call(sup)('get', `/attendance/approvals?${q}`);
        if (list.status !== 200) {
          fail('approval list', list.status, list.text);
          return [];
        }
        const items = attendanceApprovalListSchema
          .parse(list.body)
          .items.filter((x) => x.derivationHash !== null);
        if (items.length === 0) return [];
        const res = await call(sup)(
          'post',
          '/attendance/approvals',
          {
            items: items.map((x) => ({
              personId: x.personId,
              date: x.date,
              assignmentId: x.assignmentId,
              derivationHash: x.derivationHash,
            })),
          },
          randomUUID(),
        );
        if (res.status !== 200) {
          fail('approve', res.status, res.text);
          return [];
        }
        const outcomes = attendanceApprovalResultSchema
          .parse(res.body)
          .results.map((r) => r.outcome);
        const counts: Record<string, number> = { items: items.length };
        for (const o of outcomes) counts[o] = (counts[o] ?? 0) + 1;
        report.results[`approval cycle (${pass})`] = counts;
        return outcomes;
      };
      const approvalCycle = (async () => {
        await sleep(DURATION_MS * 0.6);
        const outcomes = await approveWeek('during the run');
        if (outcomes.length !== 8 * 7) fail('approve', 200, `${outcomes.length} items`);
        const unexpected = outcomes.filter(
          (o) => o !== 'APPROVED' && o !== 'ATTENDANCE_RECOMPUTE_PENDING',
        );
        if (unexpected.length > 0) fail('approve', 200, JSON.stringify(unexpected.slice(0, 5)));
      })().catch((e: unknown) => errors.push(`approval cycle: ${String(e)}`));

      await Promise.all([
        ...kioskLanes,
        ...supervisorLanes,
        resourceSampler,
        lockSampler,
        recalculation,
        approvalCycle,
      ]);
      // Let the scheduler finish the recalculation's re-derivation (one batch per 60 s tick).
      const settleStart = performance.now();
      for (;;) {
        const status = await jobs.status();
        if (status.derivationBacklog.pending === 0) break;
        expect(
          performance.now() - settleStart,
          'the scheduler did not drain the backlog',
        ).toBeLessThan(30 * MIN);
        await sleep(5_000);
      }
      report.results['settle after the run (ms)'] = Math.round(performance.now() - settleStart);
      // The approval cycle completes: the retried days are approved, and the whole week is
      // APPROVED and settled.
      const retried = await approveWeek('retry after the scheduler');
      expect(retried.every((o) => o === 'APPROVED')).toBe(true);
      {
        const sup = await fresh(w.supervisors[0]);
        const q = `from=${w.d(56)}&to=${w.d(62)}&programId=${w.programs[0]}&limit=100`;
        const week = attendanceApprovalListSchema.parse(
          (await call(sup)('get', `/attendance/approvals?${q}`)).body,
        ).items;
        expect(week).toHaveLength(8 * 7);
        expect(week.every((x) => x.approvalStatus === 'APPROVED' && x.settled)).toBe(true);
      }

      // Functional and stability checks (always enforced).
      expect(errors).toEqual([]);
      expect(report.results['recalculation id'], 'the recalculation committed').toBeDefined();
      expect(report.results['approval cycle (during the run)']).toBeDefined();
      expect(await failedJobRuns(prisma)).toBe(0);
      const runs = await prisma.attendanceJobRun.findMany();
      expect(runs.length).toBeGreaterThan(0);
      for (const r of runs) {
        expect(r.consecutiveFailures, r.job).toBe(0);
        expect(r.lastSucceededAt, r.job).not.toBeNull();
      }
      await expectNoInvariantViolations(prisma);

      const values = (s: Sample[], from: number, to: number) =>
        s.filter((x) => x.at >= from && x.at < to).map((x) => x.ms);
      const first = (s: Sample[]) => values(s, 0, WINDOW_MS);
      const last = (s: Sample[]) => values(s, DURATION_MS - WINDOW_MS, Infinity);
      for (const [name, s] of Object.entries(series)) {
        report.record(
          `${name} (all)`,
          s.map((x) => x.ms),
        );
        report.record(`${name} (first window)`, first(s));
        report.record(`${name} (last window)`, last(s));
      }
      report.results['windows (ms)'] = { duration: DURATION_MS, window: WINDOW_MS };
      const ids = series.identify.map((x) => x.ms);
      const acts = series.action.map((x) => x.ms);
      const reads95 = series.dayRead.map((x) => x.ms);
      timing('identify (sustained)', 'p50', pct(ids, 0.5), X.identifyP50Ms);
      timing('identify (sustained)', 'p95', pct(ids, 0.95), X.identifyP95Ms);
      timing('capture action (sustained)', 'p50', pct(acts, 0.5), X.actionP50Ms);
      timing('capture action (sustained)', 'p95', pct(acts, 0.95), X.actionP95Ms);
      timing('day read (sustained)', 'p95', pct(reads95, 0.95), X.dayReadP95Ms);
      for (const name of ['identify', 'action', 'dayRead'] as const) {
        const a = first(series[name]);
        const b = last(series[name]);
        if (a.length < 3 || b.length < 3) {
          // Only a short smoke can have so few samples; an acceptance-length run must not.
          expect(acceptanceLength, `${name}: too few samples in a window`).toBe(false);
          report.results[`${name} drift`] = 'not evaluated: too few samples (short run)';
          continue;
        }
        const limit = pct(a, 0.95) * P.sustainedDriftRatio;
        timing(`${name} drift [PROPOSED, Owner pending]`, 'last-window p95', pct(b, 0.95), limit);
      }
      // Stability: connections and heap (PROPOSED measurable form, Owner pending).
      const inWindow = (from: number, to: number) =>
        resources.filter((r) => r.at >= from && r.at < to);
      const r1 = inWindow(0, WINDOW_MS);
      const r2 = inWindow(DURATION_MS - WINDOW_MS, Infinity);
      expect(r1.length).toBeGreaterThan(0);
      expect(r2.length).toBeGreaterThan(0);
      const maxConn1 = Math.max(...r1.map((r) => r.connections));
      const maxConn2 = Math.max(...r2.map((r) => r.connections));
      const heap1 = pct(
        r1.map((r) => r.heap),
        0.5,
      );
      const heap2 = pct(
        r2.map((r) => r.heap),
        0.5,
      );
      report.results['resources'] = {
        connectionsFirstMax: maxConn1,
        connectionsLastMax: maxConn2,
        heapFirstMedianMB: Math.round(heap1 / 1e6),
        heapLastMedianMB: Math.round(heap2 / 1e6),
        rssLastMB: Math.round(r2[r2.length - 1]!.rss / 1e6),
        samples: resources.length,
      };
      if (acceptanceLength) {
        expect(maxConn2, 'database connections grew').toBeLessThanOrEqual(
          maxConn1 + P.sustainedConnectionSlack,
        );
        expect(heap2, 'API heap grew').toBeLessThanOrEqual(heap1 * P.sustainedHeapGrowthRatio);
      } else {
        report.results['resources (short run)'] = 'reported only: stability needs a 2-hour run';
      }
      report.record('sampled lock waits (ms, ungranted locks seen every 250 ms)', lockWaits);
      timing(
        'longest sampled lock wait',
        'max',
        lockWaits.length ? Math.max(...lockWaits) : 0,
        X.lockHoldP95Ms,
      );
    },
    DURATION_MS + 3 * 3_600_000,
  );
});
