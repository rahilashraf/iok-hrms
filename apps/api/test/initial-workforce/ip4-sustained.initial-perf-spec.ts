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
import { timingModeFrom } from '../../scripts/perf-timing-gate.js';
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
  APPROVED_INITIAL_THRESHOLDS as P,
  timed,
  timedRules,
  type WorkforcePerson,
} from '../support/initial-workforce.js';
import { TestKiosk } from '../support/kiosk.js';
import { connect } from '../support/schedule-sql.js';
import { timetableClient } from '../support/timetable.js';

/**
 * The run length in minutes. Default 30: the initial-release acceptance session (Owner direction
 * 2026-12-25: one realistic 30-minute session). 120 is the full-scale benchmark (plan §5.1 IP-4
 * as first written): non-blocking future scalability work, labelled as such. A few minutes: a
 * diagnostic smoke only.
 */
const DURATION_MIN = Number(process.env.IOK_PERF_SUSTAINED_MINUTES ?? '30');
if (!Number.isFinite(DURATION_MIN) || DURATION_MIN < 1 || DURATION_MIN > 600) {
  throw new Error('IOK_PERF_SUSTAINED_MINUTES must be a number of minutes between 1 and 600');
}
/** Initial-release acceptance: one 30-minute session (Owner direction 2026-12-25). */
const ACCEPTANCE_MIN = 30;
/** The full-scale sustained benchmark: deferred, non-blocking, never initial-release acceptance. */
const FULL_SCALE_BENCHMARK_MIN = 120;
const DURATION_MS = DURATION_MIN * MIN;
const acceptanceLength = DURATION_MIN >= ACCEPTANCE_MIN;
const runKind =
  DURATION_MIN === ACCEPTANCE_MIN
    ? 'initial-release acceptance session (30 min)'
    : DURATION_MIN >= FULL_SCALE_BENCHMARK_MIN
      ? 'full-scale benchmark (deferred, non-blocking; not initial-release acceptance)'
      : DURATION_MIN > ACCEPTANCE_MIN
        ? 'longer than the initial-release session (non-blocking; not initial-release acceptance)'
        : 'diagnostic smoke (not acceptance)';
// Fail at start-up: in enforce mode (the default, the only mode valid for acceptance) a run
// shorter than the 30-minute session is refused. Only diagnostic mode may run a short smoke.
if (timingModeFrom(process.env) === 'enforce' && !acceptanceLength) {
  throw new Error(
    `IOK_PERF_SUSTAINED_MINUTES=${DURATION_MIN} is shorter than the ${ACCEPTANCE_MIN}-minute IP-4 acceptance run: ` +
      'refused in enforce mode. A short smoke needs PERF_TIMING_MODE=diagnostic (test:perf:initial:smoke).',
  );
}
/**
 * First and last windows for the drift and stability checks: 15 minutes, or a quarter of a
 * shorter run (unchanged formula). In the 30-minute session that is 7.5 minutes: the first window
 * ends before the recalculation (40%) and the last starts after the approval cycle (60%) and its
 * re-derivation. Window length for the 30-minute session: Owner decision (docs §5).
 */
const WINDOW_MS = Math.min(15 * MIN, DURATION_MS / 4);
/**
 * Load: three times the expected initial peak (approved by the Owner 2026-12-25): the expected
 * initial peak is the shift start, 15 kiosk interactions within 5 minutes (3 a minute). Three
 * times that is 9 a minute: each of the 3 kiosks performs one identification and one capture
 * every 20 s.
 */
const KIOSK_CYCLE_MS = 20_000;
/** Each of the 2 supervisors reads the day list, a timesheet and one day detail every 30 s. */
const SUPERVISOR_CYCLE_MS = 30_000;
const SAMPLE_MS = 10_000;
const LOCK_SAMPLE_MS = 250;

/**
 * Advisory lock classes (pg_advisory_xact_lock(class int, key int): pg_locks.classid = class,
 * objsubid = 2) taken by the kiosk identification and capture transactions.
 */
const KIOSK_PATH_CLASSES: Readonly<Record<number, string>> = {
  7402: 'kiosk identify (kiosk-identify.service.ts IDENTIFY_LOCK_CLASS)',
  7403: 'kiosk security events (kiosk-security-events.ts EVENT_LOCK_CLASS)',
  7405: 'kiosk refusal (kiosk-device-auth.ts REFUSAL_LOCK_CLASS)',
  7411: 'kiosk capture idempotency (attendance-capture.service.ts CAPTURE_IDEMPOTENCY_LOCK_CLASS)',
};
const isKioskClass = (c: number) => c in KIOSK_PATH_CLASSES;
/** Other advisory classes the IP-4 workload can wait on (for the report). */
const OTHER_CLASSES: Readonly<Record<number, string>> = {
  7101: 'API idempotency (idempotency.service.ts IDEMPOTENCY_LOCK_CLASS)',
  7420: 'job leader (job-leader.ts; session-level, try-lock only)',
  7430: 'policy-change fence (schedule-evidence.ts POLICY_FENCE_CLASS)',
  7431: 'recalculation busy (attendance-recalculation.service.ts; try-lock only)',
};

/** One ungranted lock seen by the sampler. */
interface LockWaitSample {
  at: number;
  ms: number;
  pid: number;
  /** pg_locks.waitstart: with pid and the lock, identifies one wait across samples. */
  waitstart: string;
  locktype: string;
  mode: string;
  /** Relation name, advisory class, transaction id or tuple, as applicable. */
  object: string;
  /** Advisory classes the WAITING backend already holds (granted) in its transaction. */
  waiterHolds: number[];
  waiterQuery: string;
  blockerQueries: string[];
  blockerHolds: number[];
  path: 'capture' | 'scheduler-recalculation-other';
}

/**
 * Classifies a wait: the kiosk capture path (series a) when the WAITING backend is a kiosk
 * identification or capture transaction, i.e. it waits for or already holds one of the kiosk
 * advisory classes (the capture takes 7411 first, before its device, token and Person locks;
 * identification takes 7402 right after its device row), or its waiting statement is on a kiosk
 * table (the device FOR SHARE before 7402). Everything else is series (b): the scheduler
 * (consumer, detection jobs, leader), the recalculation, approvals and reads.
 */
function classifyWait(x: Omit<LockWaitSample, 'path'>, advisoryClass: number | null) {
  const capture =
    (advisoryClass !== null && isKioskClass(advisoryClass)) ||
    x.waiterHolds.some(isKioskClass) ||
    /\bkiosk_[a-z_]+/.test(x.waiterQuery);
  return capture ? 'capture' : 'scheduler-recalculation-other';
}

/** Whether a wait's blocker is itself a kiosk identification or capture transaction. */
const blockedByKiosk = (x: LockWaitSample) =>
  x.blockerHolds.some(isKioskClass) || x.blockerQueries.some((q) => /\bkiosk_[a-z_]+/.test(q));

/**
 * Count, max, p95 and the lock types/objects of one series. A wait seen by several samples
 * (every 250 ms) counts once, at the longest duration observed (a lower bound of its length).
 */
function waitSeries(all: readonly LockWaitSample[]) {
  const distinct = new Map<string, LockWaitSample>();
  for (const x of all) {
    const id = `${x.pid}|${x.waitstart}|${x.locktype}|${x.mode}|${x.object}`;
    const known = distinct.get(id);
    if (!known || x.ms > known.ms) distinct.set(id, x);
  }
  const samples = [...distinct.values()];
  const part = (v: LockWaitSample[]) => ({
    count: v.length,
    maxMs: v.length ? Math.round(Math.max(...v.map((x) => x.ms)) * 10) / 10 : 0,
  });
  const byObject = new Map<
    string,
    { count: number; maxMs: number; waiterQuery: string; blockers: string[] }
  >();
  for (const x of samples) {
    const key = `${x.locktype} ${x.mode} ${x.object}`;
    const e = byObject.get(key) ?? { count: 0, maxMs: 0, waiterQuery: x.waiterQuery, blockers: [] };
    e.count++;
    if (x.ms > e.maxMs) {
      e.maxMs = Math.round(x.ms * 10) / 10;
      e.waiterQuery = x.waiterQuery;
      e.blockers = x.blockerQueries;
    }
    byObject.set(key, e);
  }
  const ms = samples.map((x) => x.ms);
  return {
    sampledObservations: all.length,
    count: samples.length,
    maxMs: ms.length ? Math.round(Math.max(...ms) * 10) / 10 : 0,
    p95Ms: Math.round(pct(ms, 0.95) * 10) / 10,
    over15Ms: samples.filter((x) => x.ms > X.lockHoldP95Ms).length,
    byBlocker: {
      kioskCaptureOrIdentify: part(samples.filter(blockedByKiosk)),
      schedulerRecalculationApprovalOther: part(samples.filter((x) => !blockedByKiosk(x))),
    },
    objects: [...byObject.entries()]
      .sort((a, b) => b[1].maxMs - a[1].maxMs)
      .map(([lock, e]) => ({ lock, ...e })),
    longest: [...samples]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((x) => ({
        atS: Math.round(x.at / 1000),
        ms: Math.round(x.ms * 10) / 10,
        lock: `${x.locktype} ${x.mode} ${x.object}`,
        waiterHolds: x.waiterHolds,
        waiterQuery: x.waiterQuery,
        blockerHolds: x.blockerHolds,
        blockerQueries: x.blockerQueries,
      })),
  };
}

/**
 * IP-4, sustained operational workload (INITIAL-DEPLOYMENT-PLAN §5.1). A continuous run
 * (IOK_PERF_SUSTAINED_MINUTES, default 30) at three times the expected initial peak, on a fresh
 * API instance whose background jobs run on their real scheduler at the minimum interval (60 s),
 * with the clock following real time: captures on 3 kiosks, the day list, timesheet and day-detail
 * reads of 2 Program supervisors, one recalculation (Program B, 434 historical Person-days plus today's) and an approval
 * cycle (Program A, one week).
 *
 * Pass criteria: day-read p95 ≤ 300 ms and the IP-1 kiosk thresholds (existing); p95 of the last
 * window at most 20% above the first; database connections and API heap flat (the measurable
 * form): all approved by the Owner 2026-12-25; 0 failed jobs, 0 errors, and no sampled lock wait
 * above the 15 ms lock-hold threshold (every ungranted lock, unchanged). The lock waits are also
 * REPORTED as two series (Owner decision 2026-12-25): (a) the attendance-capture path and (b) the
 * scheduler, recalculation, approvals and other; see docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md
 * §4. The default is the 30-minute initial-release session; in enforce mode a shorter run is
 * refused at start-up; in diagnostic mode it is a functional smoke, never IP-4 acceptance. A
 * 120-minute run is the deferred, non-blocking full-scale benchmark.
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
    report.results['durationMin'] = DURATION_MIN;
    report.results['acceptanceLength'] = acceptanceLength;
    report.results['runKind'] = runKind;
    process.stdout.write(`INITIAL-IP4: ${runKind}.\n`);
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
      const lockWaitSamples: LockWaitSample[] = [];
      const paused = new Set<number>();
      /** Kiosk interactions in progress, per Program. */
      const inFlight = [0, 0];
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
            const p = candidates[n++ % candidates.length]!;
            inFlight[p.program]!++;
            await interact(k, p, true)
              .catch((e: unknown) => errors.push(`kiosk ${i}: ${String(e)}`))
              .finally(() => inFlight[p.program]!--);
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
            // Every ungranted lock of this database, with its type, object, the waiting
            // statement, what the waiter already holds, and its blockers.
            const r = await own.query<{
              ms: number;
              pid: number;
              waitstart: string;
              locktype: string;
              mode: string;
              relation: string | null;
              classid: number | null;
              objid: number | null;
              objsubid: number | null;
              transactionid: string | null;
              page: number | null;
              tuple: number | null;
              waiter_query: string;
              waiter_holds: number[] | null;
              blocker_queries: string[] | null;
              blocker_holds: number[] | null;
            }>(
              `SELECT extract(epoch FROM clock_timestamp() - l.waitstart) * 1000 AS ms, l.pid,
                      l.waitstart::text AS waitstart,
                      l.locktype, l.mode, l.relation::regclass::text AS relation,
                      l.classid::int AS classid, l.objid::int8 AS objid, l.objsubid::int AS objsubid,
                      l.transactionid::text AS transactionid, l.page, l.tuple,
                      left(regexp_replace(a.query, '\\s+', ' ', 'g'), 160) AS waiter_query,
                      (SELECT array_agg(DISTINCT h.classid::int) FROM pg_locks h
                       WHERE h.pid = l.pid AND h.granted AND h.locktype = 'advisory'
                         AND h.objsubid = 2) AS waiter_holds,
                      (SELECT array_agg(left(regexp_replace(b.query, '\\s+', ' ', 'g'), 120))
                       FROM pg_stat_activity b WHERE b.pid = ANY(pg_blocking_pids(l.pid))) AS blocker_queries,
                      (SELECT array_agg(DISTINCT h.classid::int) FROM pg_locks h
                       WHERE h.pid = ANY(pg_blocking_pids(l.pid)) AND h.granted
                         AND h.locktype = 'advisory' AND h.objsubid = 2) AS blocker_holds
               FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
               WHERE NOT l.granted AND a.datname = current_database() AND l.waitstart IS NOT NULL`,
            );
            // The gate's measurement, unchanged: the longest ungranted lock of each sample.
            if (r.rows.length > 0) lockWaits.push(Math.max(...r.rows.map((x) => Number(x.ms))));
            for (const x of r.rows) {
              const advisoryClass =
                x.locktype === 'advisory' && x.objsubid === 2 ? x.classid : null;
              const object =
                x.locktype === 'advisory'
                  ? advisoryClass !== null
                    ? `class ${advisoryClass} (${KIOSK_PATH_CLASSES[advisoryClass] ?? OTHER_CLASSES[advisoryClass] ?? 'unlisted'}) key ${x.objid}`
                    : `bigint key ${x.classid}:${x.objid}`
                  : x.locktype === 'transactionid'
                    ? 'a transaction id (a row being written by the blocker)'
                    : x.locktype === 'tuple'
                      ? `tuple of ${x.relation}`
                      : (x.relation ?? x.locktype);
              const base = {
                at: elapsed(),
                ms: Number(x.ms),
                pid: x.pid,
                waitstart: x.waitstart,
                locktype: x.locktype,
                mode: x.mode,
                object,
                waiterHolds: x.waiter_holds ?? [],
                waiterQuery: x.waiter_query,
                blockerQueries: x.blocker_queries ?? [],
                blockerHolds: x.blocker_holds ?? [],
              };
              lockWaitSamples.push({ ...base, path: classifyWait(base, advisoryClass) });
            }
            await sleep(LOCK_SAMPLE_MS);
          }
        } finally {
          await own.end();
        }
      })();
      const recalculation = (async () => {
        await sleep(DURATION_MS * 0.4);
        // Program B's kiosk use pauses for the preview and commit (a capture by a covered Person in
        // between would make the commit stale, by design). The preview is taken only once Program
        // B is quiet: its in-flight interactions have finished and the scheduler has processed
        // its pending recompute requests (a request processed between the preview and the commit
        // changes the candidates' fingerprint, which would make the commit stale).
        paused.add(1);
        try {
          const quietStart = performance.now();
          const programB = w.people.filter((p) => p.program === 1).map((p) => p.id);
          for (;;) {
            const pending = await prisma.$queryRaw<{ n: number }[]>`
              SELECT count(*)::int AS n FROM attendance_recompute_requests
              WHERE person_id = ANY(${programB}::uuid[]) AND processed_at IS NULL`;
            if (inFlight[1] === 0 && pending[0]!.n === 0) break;
            if (performance.now() - quietStart > 5 * MIN) {
              return fail('recalculation', 0, 'Program B did not become quiet within 5 minutes');
            }
            await sleep(1_000);
          }
          report.results['recalculation: wait for Program B to be quiet (ms)'] = Math.round(
            performance.now() - quietStart,
          );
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
              // Fallback only: a stale preview should not happen once Program B is quiet.
              report.results['recalculation stale-preview retries'] = attempt - 1;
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
        timing(`${name} drift [approved 2026-12-25]`, 'last-window p95', pct(b, 0.95), limit);
      }
      // Stability: connections and heap (measurable form approved by the Owner 2026-12-25).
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
        report.results['resources (short run)'] =
          'reported only: stability is evaluated from the 30-minute session';
      }
      report.record('sampled lock waits (ms, ungranted locks seen every 250 ms)', lockWaits);
      // Owner decision 2026-12-25: two series, REPORTED separately; the gate below is unchanged
      // (every sampled wait, both series, against the 15 ms lock-hold threshold).
      report.results['lock waits (a) attendance-capture path (reported)'] = waitSeries(
        lockWaitSamples.filter((x) => x.path === 'capture'),
      );
      report.results['lock waits (b) scheduler/recalculation/other (reported)'] = waitSeries(
        lockWaitSamples.filter((x) => x.path !== 'capture'),
      );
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
