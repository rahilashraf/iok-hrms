import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
  kioskIdentifyResponseSchema,
  templateCreatedResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { expect } from 'vitest';
import { TimingGate, timingModeFrom } from '../../scripts/perf-timing-gate.js';
import { AttendanceJobsService } from '../../src/attendance-jobs/attendance-jobs.service.js';
import type { JobOutcome } from '../../src/attendance-jobs/job-runs.js';
import { loadWindow } from '../../src/attendance-derivation/derivation-inputs.js';
import { deriveWindow } from '../../src/attendance-derivation/derive.js';
import { Clock } from '../../src/common/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/config/app-config.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { startApp, testConfig } from '../helpers.js';
import { type Actor, actorWith } from './access.js';
import { signIn } from './identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './kiosk.js';
import { ackAttendance } from './notifications.js';
import { withPreviewToken } from './publication.js';
import { customRole, scopedActor } from './scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './scratch-database.js';
import { timetableClient } from './timetable.js';
import { addDays } from './work.js';

/**
 * Initial-workforce performance acceptance (B6p; INITIAL-DEPLOYMENT-PLAN §5.1, IP-1 to IP-5).
 *
 * The Owner-approved initial acceptance workload (2026-12-25): 15 employees and 3 kiosks across
 * the two Programs (synthetic stand-ins for IOK Foundation and IOK Islamic School), adults only,
 * TIMED attendance only. The full-scale requirements and the existing perf specs are unchanged
 * and stay required for expansion (§5.2).
 *
 * Everything here is synthetic: generated names, throwaway PINs and kiosk keys, scratch databases
 * that are dropped afterwards. Operator runbook: docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md.
 */

// ---------------------------------------------------------------------------------------------
// Workload and thresholds
// ---------------------------------------------------------------------------------------------

/** Owner-approved initial acceptance workload (2026-12-25). */
export const INITIAL_WORKLOAD = {
  persons: 15,
  /** Program A (8) and Program B (7): each Program's recalculation stays within 500 Person-days. */
  personsPerProgram: [8, 7] as const,
  kiosks: 3,
  historyDays: 62,
  supervisors: 2,
} as const;

/**
 * Existing thresholds that apply to the initial workforce. NOT relaxed: the same values as the
 * existing specs (kiosk-performance, attendance-capture-performance, attendance-day-read-performance).
 */
export const EXISTING_THRESHOLDS = {
  identifyP50Ms: 250,
  identifyP95Ms: 600,
  actionP50Ms: 150,
  actionP95Ms: 400,
  lockHoldP95Ms: 15,
  burstWallMs: 1_500,
  dayReadP95Ms: 300,
  /** The default job interval (ATTENDANCE_JOBS_INTERVAL_MS default, 15 minutes). */
  jobIntervalMs: 900_000,
} as const;

/**
 * NEW thresholds of INITIAL-DEPLOYMENT-PLAN §5.1, approved by the Owner 2026-12-25 (values
 * unchanged from the proposal). Changing one needs review (PERF-TIMING-POLICY §4.1 item 2).
 */
export const APPROVED_INITIAL_THRESHOLDS = {
  /** IP-2: recalculation preview, per recalculation of at most 500 Person-days (p95). */
  recalculationPreviewP95Ms: 10_000,
  /**
   * IP-2: recalculation commit, per recalculation of at most 500 Person-days (p95). Applied to the
   * commit request PLUS the re-derivation of every requested Person-day by back-to-back batch
   * runs (commit to fully re-derived), the stricter reading approved by the Owner; the commit
   * request alone is also reported.
   */
  recalculationCommitP95Ms: 30_000,
  /** IP-3: a 465 Person-day backlog derived (processing time, back-to-back batch runs). */
  backlog465Ms: 60_000,
  /** IP-4: the p95 of the last window is at most 20% above that of the first window. */
  sustainedDriftRatio: 1.2,
  /**
   * IP-4 "flat, no monotonic growth" made measurable (approved by the Owner 2026-12-25): API
   * heap (the vitest worker's V8 heap: the API runs in-process) in the last window at most 1.5 ×
   * the first window (median), and database connections in the last window at most the first
   * window's maximum plus 2.
   */
  sustainedHeapGrowthRatio: 1.5,
  sustainedConnectionSlack: 2,
} as const;

/**
 * The original full-scale derivation target, ≥ 50 Person-days/s (attendance-derivation-performance
 * .perf-spec.ts; REFERENCE-MACHINE.md §3). Owner decision 2026-12-25: it is reported beside every
 * measured initial-workforce rate, labelled as the full-scale target, DEFERRED and NOT PASSED,
 * whatever the measured rate: it belongs to the deferred full-scale benchmark qualification.
 */
export const FULL_SCALE_RATE_TARGET = {
  personDaysPerSecond: 50,
  label: 'full-scale target, deferred, not passed',
} as const;

/**
 * Information only, NOT an assertion: a processing rate in Person-days per second beside the
 * full-scale target of ≥ 50 Person-days/s, reported as "full-scale target, deferred, not passed".
 * The initial-workforce gates are the approved time limits.
 */
export function personDaysPerSecond(personDays: number, ms: number) {
  const rate = round1((personDays / ms) * 1000);
  return {
    gated: false,
    personDays,
    ms: Math.round(ms),
    measuredPersonDaysPerSecond: rate,
    fullScaleTarget: `>= ${FULL_SCALE_RATE_TARGET.personDaysPerSecond} Person-days/s: ${FULL_SCALE_RATE_TARGET.label}`,
    fullScaleTargetStatus: FULL_SCALE_RATE_TARGET.label,
    measuredAtOrAboveTargetRate: rate >= FULL_SCALE_RATE_TARGET.personDaysPerSecond,
  };
}

/**
 * The scheduler defaults (env.schema.ts: ATTENDANCE_JOBS_INTERVAL_MS default 900 000,
 * ATTENDANCE_JOBS_BATCH_SIZE default 100). IP-2 and IP-3 run at the default batch size and
 * check it; the settlement-delay report assumes the default interval.
 */
export const SCHEDULER_DEFAULTS = { intervalMs: 900_000, batchSize: 100 } as const;

/**
 * Owner decision 2026-12-25: a REPORTED settlement period of 30–60 minutes is accepted for initial
 * operations, provided attendance records remain correct, pending status is visible and stale
 * results cannot be approved (docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md §3.3 cites the tests). It
 * is reported, never gated.
 */
export const ACCEPTED_SETTLEMENT_RANGE_MIN = [30, 60] as const;

/**
 * The production SETTLEMENT DELAY implied by a number of PHYSICAL_RECOMPUTE batch runs. REPORTED,
 * never gated. It is separate from the processing time that IP-2 and IP-3 gate (batch runs back
 * to back). Call it only AFTER the measured processing has finished (every requested Person-day
 * re-derived): it is a projection of the production delay from completed work, never a report
 * that production settlement has completed.
 *
 * The scheduler (attendance-jobs.service.ts `tick`/`runAll`/`schedule`) runs ONE
 * PHYSICAL_RECOMPUTE batch per tick (one claim of at most `batchSize` requests,
 * physical-recompute.job.ts `run`/`claim`) and arms the next tick one interval after the
 * previous tick ENDS. Requests written at an arbitrary instant wait 0..1 interval for the first
 * tick, so `batchRuns` runs settle between (batchRuns − 1) and batchRuns intervals later, plus
 * the processing time. Until then an approval of a Person-day within ±2 days of an unprocessed
 * request is refused with ATTENDANCE_RECOMPUTE_PENDING (attendance_approval_recompute_pending,
 * migration 20261213120000; attendance-approvals.service.ts `decideOne`).
 */
export function schedulerSettlement(
  batchRuns: number,
  processingMs: number,
  intervalMs: number = SCHEDULER_DEFAULTS.intervalMs,
) {
  const earliestMin = round1((Math.max(0, batchRuns - 1) * intervalMs + processingMs) / 60_000);
  const latestMin = round1((batchRuns * intervalMs + processingMs) / 60_000);
  const latestWithinAcceptedRange = latestMin <= ACCEPTED_SETTLEMENT_RANGE_MIN[1];
  if (!latestWithinAcceptedRange) {
    process.stdout.write(
      `WARNING: projected settlement up to ${latestMin} min exceeds the Owner-accepted ${ACCEPTED_SETTLEMENT_RANGE_MIN[1]} min (${batchRuns} batch runs); report this to the Owner\n`,
    );
  }
  return {
    gated: false,
    note: 'REPORTED only: projected production settlement delay at the default scheduler interval (one batch per tick), computed after the measured processing finished; not a production settlement',
    batchRuns,
    intervalMin: intervalMs / 60_000,
    earliestMin,
    latestMin,
    ownerAcceptedReportedRangeMin: `${ACCEPTED_SETTLEMENT_RANGE_MIN[0]}-${ACCEPTED_SETTLEMENT_RANGE_MIN[1]} (Owner 2026-12-25; reported, not gated)`,
    latestWithinAcceptedRange,
    ...(latestWithinAcceptedRange
      ? {}
      : {
          warning: `projected settlement exceeds the Owner-accepted ${ACCEPTED_SETTLEMENT_RANGE_MIN[1]} minutes: report to the Owner`,
        }),
  };
}

// ---------------------------------------------------------------------------------------------
// Clock: manual during the seed, optionally following real time for the sustained run
// ---------------------------------------------------------------------------------------------

/**
 * A test clock that moves only when told to (like ManualClock), and that can be switched to follow
 * real elapsed time from the current instant (IP-4: background jobs on real timers).
 */
export class PerfClock extends Clock {
  private base: number;
  private anchor: number | null = null;

  constructor(start: number) {
    super();
    this.base = start;
  }

  now(): Date {
    const running = this.anchor === null ? 0 : performance.now() - this.anchor;
    return new Date(Math.floor(this.base + running));
  }

  advance(ms: number): void {
    this.base += ms;
  }

  /** Move to `instant` (never backwards). */
  moveTo(instant: number): void {
    const delta = instant - this.now().getTime();
    if (delta > 0) this.advance(delta);
  }

  /** From now on, time also passes in real time. */
  follow(): void {
    if (this.anchor === null) this.anchor = performance.now();
  }
}

// ---------------------------------------------------------------------------------------------
// Statistics and the timing gate (PERF-TIMING-POLICY: enforce by default, diagnostic on request)
// ---------------------------------------------------------------------------------------------

/** The percentile definition of the existing specs. */
export const pct = (v: readonly number[], p: number): number =>
  [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export interface Summary {
  p50: number;
  p95: number;
  max: number;
  n: number;
}
export const summarize = (v: readonly number[]): Summary => ({
  p50: round1(pct(v, 0.5)),
  p95: round1(pct(v, 0.95)),
  max: round1(v.length ? Math.max(...v) : 0),
  n: v.length,
});

export async function timed<T>(f: () => Promise<T>): Promise<[number, T]> {
  const t = performance.now();
  const r = await f();
  return [performance.now() - t, r];
}

/**
 * The perf report and timing gate of one spec. Absolute timing thresholds go through `timing()`:
 * a hard assertion in enforce mode (the default, the only mode valid for acceptance), reported
 * in diagnostic mode (misses beyond 3 × the limit still fail). Functional and exactly-once checks
 * are plain `expect` calls and always enforced.
 */
export function perfReport(tag: string) {
  const gate = new TimingGate(timingModeFrom(process.env));
  const results: Record<string, unknown> = {};
  function timing(label: string, metric: string, actual: number, limit: number, inclusive = true) {
    const verdict = gate.check(label, metric, actual, limit, inclusive);
    if (verdict.kind === 'pass' || verdict.kind === 'diagnostic-miss') return;
    const message =
      verdict.kind === 'gross-miss'
        ? `${label} ${metric}: beyond the diagnostic gross-regression backstop`
        : `${label} ${metric}`;
    if (inclusive) expect(actual, message).toBeLessThanOrEqual(limit);
    else expect(actual, message).toBeLessThan(limit);
    throw new Error(`timing gate verdict ${verdict.kind} did not fail for ${message}`);
  }
  return {
    gate,
    results,
    timing,
    record(name: string, v: readonly number[]): Summary {
      const s = summarize(v);
      results[name] = s;
      return s;
    },
    banner(): void {
      process.stdout.write(`${gate.banner()}\n`);
      if (gate.mode === 'diagnostic') {
        process.stdout.write(
          `${tag}: DIAGNOSTIC run. Timings are informational and are NOT reference results.\n`,
        );
      }
    },
    finish(): void {
      process.stdout.write(`${tag} ${JSON.stringify({ mode: gate.mode, results })}\n`);
      process.stdout.write(`${gate.banner()}\n${gate.report()}\n`);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The synthetic world
// ---------------------------------------------------------------------------------------------

export interface WorkforcePerson {
  readonly id: string;
  readonly program: 0 | 1;
  readonly assignmentId: string;
  readonly number: string;
  readonly pin: string;
}

type ApiCall = ReturnType<typeof timetableClient>['call'];
type DropFirst<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;

export interface InitialWorld {
  readonly app: INestApplication;
  readonly scratch: ScratchDatabase;
  readonly prisma: PrismaService;
  readonly jobs: AttendanceJobsService;
  readonly clock: PerfClock;
  readonly t: ReturnType<typeof timetableClient>;
  readonly programs: readonly [string, string];
  readonly policies: readonly [string, string];
  readonly rules: AttendancePolicyRules;
  readonly people: readonly WorkforcePerson[];
  readonly kiosks: readonly TestKiosk[];
  /** One supervisor per Program (PROGRAM scope: attendance.read, approve; workforce.read). */
  readonly supervisors: readonly [Actor, Actor];
  /** Day n of the timeline (day 0: the seed; history: days 1..62; "today": day 63). */
  readonly d: (n: number) => string;
  /** A Toronto wall time on a date (the timeline is inside EDT, UTC−4, by design). */
  readonly at: (date: string, hhmm: string) => number;
  readonly today: () => string;
  /** The synthetic Owner account (sign in again with `signIn(app, ownerUser)`). */
  readonly ownerUser: Actor['user'];
  owner(): Promise<Actor>;
  /** `actor` with a session signed in within the last 10 minutes of the test clock. */
  fresh(actor: Actor): Promise<Actor>;
  call(actor: Actor): (...args: DropFirst<Parameters<ApiCall>>) => ReturnType<ApiCall>;
  close(): Promise<void>;
}

/** The timeline starts 2027-05-01 (Toronto, EDT); history 05-02 .. 07-02; "today" 07-03. */
export const TIMELINE_START = '2027-05-01';
const MIN = 60_000;
const HOUR = 3_600_000;
export const SHIFT = { start: '09:00', breakStart: '12:00', breakEnd: '12:30', end: '17:00' };
export const SHIFT_MS = 8 * HOUR;
export const BREAK_MS = 30 * MIN;

/** The TIMED policy of both Programs (the recalculation changes only the break classification). */
export function timedRules(classification: 'PAID' | 'UNPAID'): AttendancePolicyRules {
  return {
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: 5,
      graceEarlyDepartureMinutes: 5,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  };
}

export interface WorldOptions {
  /** Scratch database label; the database is named iok_<label>_<hex>_test. */
  readonly label: string;
  /** Extra configuration (for example the job scheduler for IP-4). */
  readonly config?: NodeJS.ProcessEnv;
  /** Record and derive the 62 days of history (default true). */
  readonly history?: boolean;
  readonly log?: (line: string) => void;
}

/**
 * Seeds the initial-workforce world through the real API: the organization default (NONE, with
 * the session rules) and a TIMED policy per Program (effective day 1), 15 Persons with one EMPLOYMENT assignment each (8 in Program A, 7 in
 * Program B), attendance numbers and PINs, a published daily 09:00–17:00 schedule (days 1–70),
 * 3 enrolled kiosks, 2 Program supervisors and 62 days of history (manual evidence 09:00–17:00
 * with a 12:00–12:30 break, derived by the real consumer). The clock ends on day 63, 06:00.
 */
export async function buildInitialWorld(opts: WorldOptions): Promise<InitialWorld> {
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const d = (n: number) => addDays(TIMELINE_START, n);
  const at = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00.000-04:00`);
  const clock = new PerfClock(at(d(0), '12:00'));
  const scratch = await createScratchDatabase(opts.label);
  const opened: { app?: INestApplication } = {};
  try {
    return await seed(opts, log, d, at, clock, scratch, opened);
  } catch (error) {
    await opened.app?.close();
    await scratch.drop();
    throw error;
  }
}

async function seed(
  opts: WorldOptions,
  log: (line: string) => void,
  d: (n: number) => string,
  at: (date: string, hhmm: string) => number,
  clock: PerfClock,
  scratch: ScratchDatabase,
  opened: { app?: INestApplication },
): Promise<InitialWorld> {
  const app = await startApp(
    testConfig({
      DATABASE_URL: scratch.url,
      LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
      LOGIN_RATE_LIMIT_PER_IP: '10000',
      RATE_LIMIT_MAX: '100000',
      TRUST_PROXY_HOPS: '1',
      ...opts.config,
    }),
    { clock },
  );
  opened.app = app;
  const prisma = app.get(PrismaService);
  const jobs = app.get(AttendanceJobsService);
  const t = timetableClient(app);
  const call = (actor: Actor) => t.call.bind(null, actor);
  let owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
  let ownerAt = clock.now().getTime();
  const freshOwner = async (): Promise<Actor> => {
    if (clock.now().getTime() - ownerAt >= 10 * MIN) {
      owner = { user: owner.user, session: await signIn(app, owner.user) };
      ownerAt = clock.now().getTime();
    }
    return owner;
  };
  const ok = (res: request.Response, status: number, what: string) => {
    if (res.status !== status) {
      throw new Error(`${what}: expected ${status}, got ${res.status}: ${res.text.slice(0, 400)}`);
    }
    return res.body as unknown;
  };

  const started = performance.now();
  const location = await t.location(owner, `Synthetic Site ${t.letters()}`);
  const programs = [
    await t.program(owner, `Synthetic Foundation Program ${t.letters()}`),
    await t.program(owner, `Synthetic School Program ${t.letters()}`),
  ] as const;
  const position = await t.position(owner, `Synthetic Staff ${t.letters()}`);
  const rules = timedRules('UNPAID');
  // The organization default (NONE): session rules come from the organization policy.
  const orgPolicy = ok(
    await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic organization ${t.letters()}`,
        reason: 'Synthetic',
        revision: {
          mode: 'NONE',
          rules: {
            rounding: 'NONE',
            approval: { required: true, blockingExceptionTypes: [] },
            corrections: { employeeRequestsEnabled: false },
            recordingMethods: ['MANUAL'],
            kioskActions: [],
            session: rules.session,
          },
          effectiveFrom: d(1),
        },
      },
      randomUUID(),
    ),
    201,
    'organization policy',
  ) as { id: string };
  ok(
    await call(owner)(
      'post',
      '/attendance/policy-bindings',
      { policyId: orgPolicy.id, level: 'ORGANIZATION', effectiveFrom: d(1), reason: 'Synthetic' },
      randomUUID(),
    ),
    201,
    'organization binding',
  );
  const policies: string[] = [];
  for (const [i, programId] of programs.entries()) {
    const policy = ok(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Synthetic TIMED ${i} ${t.letters()}`,
          reason: 'Synthetic',
          revision: { mode: 'TIMED', rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      ),
      201,
      'policy',
    ) as { id: string };
    ok(
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId: policy.id,
          level: 'PROGRAM',
          targetId: programId,
          effectiveFrom: d(1),
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
      201,
      'binding',
    );
    policies.push(policy.id);
  }

  const people: WorkforcePerson[] = [];
  for (const [program, count] of INITIAL_WORKLOAD.personsPerProgram.entries()) {
    for (let i = 0; i < count; i++) {
      const o = await freshOwner();
      const id = await t.imamPerson(o, 'KNOWN_ADULT');
      const eng = await t.engagement(o, id, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const assignmentId = (
        await t.assignment(o, eng.id, {
          positionId: position,
          programId: programs[program],
          startDate: d(-30),
        })
      ).id;
      const identity = attendanceIdentitySchema.parse(
        ok(
          // The employee ID assigned at profile creation is the kiosk number (PR #90).
          await call(o)('get', `/attendance/identities?personId=${id}`),
          200,
          'identity',
        ),
      );
      const pin = issuePinResponseSchema.parse(
        ok(
          await call(o)(
            'post',
            `/attendance/identities/${id}/pin`,
            { reason: 'Synthetic' },
            randomUUID(),
          ),
          200,
          'pin',
        ),
      ).pin;
      // A daily 09:00–17:00 template for days 1..70, activated (duties materialized).
      const template = templateCreatedResponseSchema.parse(
        ok(
          await call(o)('post', '/schedules/templates', {
            assignmentId,
            weekdays: [1, 2, 3, 4, 5, 6, 7],
            startDate: d(1),
            endDate: d(70),
            localStartTime: SHIFT.start,
            localEndTime: SHIFT.end,
            label: 'Synthetic shift',
          }),
          201,
          'template',
        ),
      );
      ok(
        await call(o)('post', `/schedules/templates/${template.template.id}/activate`, {
          version: template.template.version,
        }),
        200,
        'activate',
      );
      people.push({
        id,
        program: program as 0 | 1,
        assignmentId,
        number: identity.attendanceNumber as string,
        pin,
      });
    }
  }
  for (const programId of programs) {
    const o = await freshOwner();
    const body = await withPreviewToken(t, o, ackAttendance({ programId, from: d(1), to: d(70) }));
    ok(await call(o)('post', '/schedules/publications', body, randomUUID()), 201, 'publication');
  }

  const kiosks: TestKiosk[] = [];
  for (let i = 0; i < INITIAL_WORKLOAD.kiosks; i++) {
    const created = createKioskDeviceResponseSchema.parse(
      ok(
        await call(await freshOwner())(
          'post',
          '/attendance/kiosks',
          {
            name: `Synthetic kiosk ${i} ${t.letters()}`,
            workLocationId: location,
            permittedActions: ['CLOCK', 'BREAK'],
          },
          randomUUID(),
        ),
        201,
        'kiosk',
      ),
    );
    const key = await newKioskKey();
    const res = await enrollRequest(app, created.enrollmentCode, key, {
      'x-forwarded-for': `198.51.100.${i + 1}`,
    });
    expect(res.status).toBe(200);
    const k = new TestKiosk(app, created.device.id, key, 1);
    k.tick = () => clock.advance(1);
    kiosks.push(k);
  }

  const supervisorRole = await customRole(
    app,
    'Synthetic Program supervisor',
    ['attendance.read', 'attendance.approve', 'workforce.read'],
    ['PROGRAM'],
  );
  const supervisorActors: Actor[] = [];
  for (const [i, programId] of programs.entries()) {
    supervisorActors.push(
      await scopedActor(app, `Synthetic Supervisor ${i}`, supervisorRole, 'PROGRAM', programId),
    );
  }
  const sessions = new Map<string, { actor: Actor; at: number }>();
  log(`seed: workforce, schedule and kiosks in ${Math.round(performance.now() - started)} ms`);

  const world: InitialWorld = {
    app,
    scratch,
    prisma,
    jobs,
    clock,
    t,
    programs,
    policies: policies as unknown as readonly [string, string],
    rules,
    people,
    kiosks,
    supervisors: supervisorActors as unknown as readonly [Actor, Actor],
    d,
    at,
    today: () =>
      new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(clock.now()),
    ownerUser: owner.user,
    async fresh(actor: Actor) {
      const known = sessions.get(actor.user.id);
      if (known && clock.now().getTime() - known.at < 10 * MIN) return known.actor;
      const next = { user: actor.user, session: await signIn(app, actor.user) };
      sessions.set(actor.user.id, { actor: next, at: clock.now().getTime() });
      return next;
    },
    owner: freshOwner,
    call,
    async close() {
      await app.close();
      await scratch.drop();
    },
  };

  if (opts.history !== false) {
    // The evidence of days 1..62, recorded on day 63 before the shift (manual entries are past
    // instants); each Person's events in order.
    clock.moveTo(at(d(INITIAL_WORKLOAD.historyDays + 1), '06:00'));
    const h0 = performance.now();
    for (const p of people) {
      for (let day = 1; day <= INITIAL_WORKLOAD.historyDays; day++) {
        const date = d(day);
        for (const [type, hhmm] of [
          ['CLOCK_IN', SHIFT.start],
          ['BREAK_START', SHIFT.breakStart],
          ['BREAK_END', SHIFT.breakEnd],
          ['CLOCK_OUT', SHIFT.end],
        ] as const) {
          ok(
            await call(await freshOwner())(
              'post',
              '/attendance/events',
              {
                personId: p.id,
                type,
                occurredAt: new Date(at(date, hhmm)).toISOString(),
                reason: 'Synthetic history',
              },
              randomUUID(),
            ),
            201,
            `history ${type}`,
          );
        }
      }
    }
    const h1 = performance.now();
    const derived = await drainAll(world);
    log(
      `seed: history ${people.length * INITIAL_WORKLOAD.historyDays * 4} manual events in ` +
        `${Math.round(h1 - h0)} ms; ${derived} recompute consumer items (window derivations) in ${Math.round(performance.now() - h1)} ms`,
    );
    const days = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_days WHERE derivation_state = 'FULL'`;
    expect(days[0]!.n).toBe(INITIAL_WORKLOAD.persons * INITIAL_WORKLOAD.historyDays);
  }
  return world;
}

/**
 * One PHYSICAL_RECOMPUTE batch run exactly as a scheduler tick runs it: through
 * `AttendanceJobsService.runJob`, so the run is recorded in attendance_job_runs and a run-level
 * or item-level failure is visible (a failed run returns null; `failedJobRuns` counts it).
 */
export async function recomputeBatch(jobs: AttendanceJobsService): Promise<JobOutcome> {
  const outcome = await jobs.runJob('PHYSICAL_RECOMPUTE', (onItem) => jobs.recompute.run(onItem));
  expect(outcome, 'a PHYSICAL_RECOMPUTE job run failed (see attendance_job_runs)').not.toBeNull();
  expect(outcome!.failed, 'failed items in a PHYSICAL_RECOMPUTE job run').toBe(0);
  return outcome!;
}

/**
 * Runs recorded PHYSICAL_RECOMPUTE batches back to back until one claims nothing. Returns the
 * consumer items processed and the number of batch runs that claimed work (each is one scheduler
 * tick in production).
 */
export async function drainBatches(
  w: Pick<InitialWorld, 'jobs'>,
): Promise<{ processed: number; batchRuns: number }> {
  let processed = 0;
  let batchRuns = 0;
  for (let i = 0; i < 1_000; i++) {
    const r = await recomputeBatch(w.jobs);
    if ((r.details?.claimed ?? 0) === 0) return { processed, batchRuns };
    batchRuns++;
    processed += r.processed;
  }
  throw new Error('the recompute backlog did not drain');
}

/** {@link drainBatches}; returns the consumer items processed. */
export async function drainAll(w: Pick<InitialWorld, 'jobs'>): Promise<number> {
  return (await drainBatches(w)).processed;
}

/** The processing gates run at the scheduler defaults: fail if this instance does not. */
export function expectDefaultSchedulerSettings(app: INestApplication): void {
  const cfg = app.get<AppConfig>(APP_CONFIG).attendanceJobs;
  expect(cfg.batchSize, 'ATTENDANCE_JOBS_BATCH_SIZE must be the default').toBe(
    SCHEDULER_DEFAULTS.batchSize,
  );
  expect(cfg.intervalMs, 'ATTENDANCE_JOBS_INTERVAL_MS must be the default').toBe(
    SCHEDULER_DEFAULTS.intervalMs,
  );
}

// ---------------------------------------------------------------------------------------------
// Kiosk helpers
// ---------------------------------------------------------------------------------------------

/** Identify (nonce fetched before the timer); returns the latency and the interaction token. */
export async function identifyTimed(
  k: TestKiosk,
  p: Pick<WorkforcePerson, 'number' | 'pin'>,
): Promise<{ ms: number; status: number; token: string | null }> {
  k.tick?.();
  const n = await k.nonce();
  const prepared = await k.prepareSigned(
    'post',
    KIOSK_ROUTES.identify,
    { attendanceNumber: p.number, pin: p.pin },
    n,
  );
  const [ms, res] = await timed(() => prepared.fire());
  return {
    ms,
    status: res.status,
    token: res.status === 200 ? kioskIdentifyResponseSchema.parse(res.body).interactionToken : null,
  };
}

/** One signed capture whose nonce is fetched before the timer (the existing specs' method). */
export async function captureTimed(
  k: TestKiosk,
  token: string,
  action: string,
  key: string = randomUUID(),
): Promise<{ ms: number; res: request.Response }> {
  const n = await k.nonce();
  const prepared = await k.prepareSigned(
    'post',
    KIOSK_ROUTES.actions,
    { idempotencyKey: key, action },
    n,
    { interaction: token },
  );
  const [ms, res] = await timed(() => prepared.fire());
  return { ms, res };
}

// ---------------------------------------------------------------------------------------------
// The fresh-derivation oracle (INITIAL-DEPLOYMENT-PLAN §6.2 comparison)
// ---------------------------------------------------------------------------------------------

export interface OracleResult {
  readonly checked: number;
  readonly mismatches: readonly string[];
}

/**
 * Derives each Person-day afresh from the recorded evidence and the policy now in force, with the
 * consumer's own `loadWindow` and `deriveWindow` (read-only, one snapshot), and compares the day
 * and every assignment-day (state and derivation hash) with what is stored. A mismatch lists the
 * Person-day (synthetic identifiers only).
 */
export async function freshDerivationOracle(
  prisma: PrismaService,
  personDays: readonly { personId: string; date: string }[],
): Promise<OracleResult> {
  const mismatches: string[] = [];
  await prisma.$transaction(
    async (tx) => {
      for (const c of personDays) {
        const loaded = await loadWindow(tx, c.personId, c.date);
        const materialized = loaded.owners.filter(
          (x) =>
            x === c.date ||
            loaded.storedDayStates.has(x) ||
            loaded.sessions.some((s) => s.ownerDate === x),
        );
        const result = deriveWindow(
          { ...loaded, owners: materialized },
          loaded.existingAssignmentDays,
        );
        const owner = result.owners.find((o) => o.date === c.date);
        const stored = await tx.$queryRaw<{ state: string; hash: string | null }[]>`
          SELECT derivation_state::text AS state, encode(derivation_hash, 'hex') AS hash
          FROM attendance_days WHERE person_id = ${c.personId}::uuid AND local_date = ${c.date}::date`;
        const fresh = owner?.hash ? owner.hash.toString('hex') : null;
        if (!stored[0] || stored[0].state !== owner?.state || stored[0].hash !== fresh) {
          mismatches.push(`${c.personId} ${c.date} day`);
        }
        const ads = await tx.$queryRaw<{ id: string; state: string; hash: string | null }[]>`
          SELECT assignment_id AS id, derivation_state::text AS state,
                 encode(derivation_hash, 'hex') AS hash
          FROM attendance_day_assignments
          WHERE person_id = ${c.personId}::uuid AND local_date = ${c.date}::date`;
        const freshAds = result.assignmentDays.filter((a) => a.date === c.date);
        if (ads.length !== freshAds.length) mismatches.push(`${c.personId} ${c.date} count`);
        for (const f of freshAds) {
          const s = ads.find((a) => a.id === f.assignmentId);
          const fh = f.hash ? f.hash.toString('hex') : null;
          if (!s || s.state !== f.state || s.hash !== fh) {
            mismatches.push(`${c.personId} ${c.date} assignment ${f.assignmentId}`);
          }
        }
      }
    },
    { timeout: 600_000, maxWait: 60_000 },
  );
  return { checked: personDays.length, mismatches };
}

/** The Person-days of `people` on dates `from..to` (inclusive). */
export function personDays(
  people: readonly Pick<WorkforcePerson, 'id'>[],
  d: (n: number) => string,
  from: number,
  to: number,
): { personId: string; date: string }[] {
  const out: { personId: string; date: string }[] = [];
  for (const p of people) for (let n = from; n <= to; n++) out.push({ personId: p.id, date: d(n) });
  return out;
}

/** Stored day totals, for the independent arithmetic check. */
export async function dayTotals(
  prisma: PrismaService,
  personIds: readonly string[],
  from: string,
  to: string,
): Promise<
  {
    person_id: string;
    local_date: string;
    state: string;
    physical_ms: number;
    net_unique_ms: number;
    break_paid_ms: number;
    break_unpaid_ms: number;
  }[]
> {
  return prisma.$queryRaw`
    SELECT person_id::text, to_char(local_date, 'YYYY-MM-DD') AS local_date,
           derivation_state::text AS state, physical_ms::float8 AS physical_ms,
           net_unique_ms::float8 AS net_unique_ms, break_paid_ms::float8 AS break_paid_ms,
           break_unpaid_ms::float8 AS break_unpaid_ms
    FROM attendance_days
    WHERE person_id = ANY(${[...personIds]}::uuid[])
      AND local_date BETWEEN ${from}::date AND ${to}::date
    ORDER BY person_id, local_date`;
}

/** Job runs recorded as failed (run-level or item-level) since the database was created. */
export async function failedJobRuns(prisma: PrismaService): Promise<number> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT coalesce(sum(total_failed), 0)::int AS n FROM attendance_job_runs`;
  return rows[0]!.n;
}

/** The PERF_TIMING_MODE-independent invariant view must be empty. */
export async function expectNoInvariantViolations(prisma: PrismaService): Promise<void> {
  expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
}

export { HOUR, MIN };
