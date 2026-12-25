/**
 * IP-4 lock-wait classification and gates (initial-workforce acceptance, B6p), Owner decision
 * 2026-12-25, option C (docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md §4):
 *
 * 1. **Kiosk-caused waits, gated at 15 ms (maximum):** every sampled wait whose BLOCKER is a kiosk
 *    capture or identification transaction, whichever series the waiter is in. Such a wait is the
 *    capture's own lock hold seen from the other side, which the 15 ms capture lock-hold threshold
 *    bounds. A wait whose blocker could not be identified by the sampler is gated here too
 *    (conservative: it might have been a kiosk).
 * 2. **Scheduler, recalculation, approval and other waits, gated below the shortest configured
 *    timeout of those paths:** every wait of series (b) (the waiter is not a kiosk transaction)
 *    whose blocker is not a kiosk. Each must stay strictly below
 *    {@link SCHEDULER_PATH_WAIT_BOUND_MS} (5 000 ms, the recalculation preview's `lock_timeout`;
 *    see {@link SCHEDULER_PATH_TIMEOUTS_MS}).
 * 3. **Capture waits behind the scheduler or approvals, gated below the kiosk transaction
 *    timeout:** a kiosk transaction that waits for a non-kiosk blocker (an approval batch, a
 *    consumer re-derivation, the policy fence). Each must stay strictly below
 *    {@link KIOSK_TX_TIMEOUT_MS} (15 000 ms, the capture and identification transaction timeout;
 *    see {@link KIOSK_PATH_TIMEOUTS_MS}). Their typical cost is also inside the gated capture
 *    action latency (p95 ≤ 400 ms).
 *
 * Kept dependency-free (no vitest, no Nest) so the unit spec exercises it directly.
 */

/** The capture Person-lock-hold threshold (existing, not relaxed): the kiosk-caused gate. */
export const KIOSK_CAUSED_WAIT_LIMIT_MS = 15;

/**
 * Advisory lock classes (pg_advisory_xact_lock(class int, key int): pg_locks.classid = class,
 * objsubid = 2) taken by the kiosk identification and capture transactions.
 */
export const KIOSK_PATH_CLASSES: Readonly<Record<number, string>> = {
  7402: 'kiosk identify (kiosk-identify.service.ts IDENTIFY_LOCK_CLASS)',
  7403: 'kiosk security events (kiosk-security-events.ts EVENT_LOCK_CLASS)',
  7405: 'kiosk refusal (kiosk-device-auth.ts REFUSAL_LOCK_CLASS)',
  7411: 'kiosk capture idempotency (attendance-capture.service.ts CAPTURE_IDEMPOTENCY_LOCK_CLASS)',
};
export const isKioskClass = (c: number): boolean => c in KIOSK_PATH_CLASSES;

/** Other advisory classes the IP-4 workload can wait on (for the report). */
export const OTHER_CLASSES: Readonly<Record<number, string>> = {
  7101: 'API idempotency (idempotency.service.ts IDEMPOTENCY_LOCK_CLASS)',
  7420: 'job leader (job-leader.ts; session-level, try-lock only)',
  7430: 'policy-change fence (schedule-evidence.ts POLICY_FENCE_CLASS)',
  7431: 'recalculation busy (attendance-recalculation.service.ts; try-lock only)',
};

/**
 * The timeouts configured in code for the scheduler, recalculation and approval paths that IP-4
 * exercises (series b). Every value is checked against its source file by the unit spec, so a
 * change there fails the unit tests instead of silently moving the bound. No database-level
 * `statement_timeout` or `lock_timeout` is configured for the API's Prisma pool
 * (prisma.service.ts); the job leader's own connection sets `statement_timeout` (try-locks only).
 */
export const SCHEDULER_PATH_TIMEOUTS_MS = [
  {
    path: 'recalculation preview: SET LOCAL lock_timeout',
    file: 'src/attendance/attendance-recalculation.service.ts',
    source: "SET LOCAL lock_timeout = '5s'",
    ms: 5_000,
  },
  {
    path: 'recalculation eligibility check: CHECK_TX transaction timeout',
    file: 'src/attendance/attendance-recalculation.service.ts',
    source: 'const CHECK_TX = { maxWait: 5_000, timeout: 10_000 };',
    ms: 10_000,
  },
  {
    path: 'job leader connection: statement_timeout (LEADER_IO_TIMEOUT_MS)',
    file: 'src/attendance-jobs/job-leader.ts',
    source: 'export const LEADER_IO_TIMEOUT_MS = 10_000;',
    ms: 10_000,
  },
  {
    path: 'physical recompute consumer: transaction timeout',
    file: 'src/attendance-jobs/physical-recompute.job.ts',
    source: '{ maxWait: 10_000, timeout: 30_000 }',
    ms: 30_000,
  },
  {
    path: 'missing clock-out detection job: transaction timeout',
    file: 'src/attendance-jobs/missing-clock-out.job.ts',
    source: '{ maxWait: 10_000, timeout: 30_000 }',
    ms: 30_000,
  },
  {
    path: 'approvals: transaction timeout',
    file: 'src/attendance-review/attendance-approvals.service.ts',
    source: "{ lock: 'shared', transaction: { maxWait: 10_000, timeout: 30_000 } }",
    ms: 30_000,
  },
  {
    path: 'period reads (day list, timesheets): transaction timeout',
    file: 'src/attendance-read/attendance-period.service.ts',
    source: 'timeout: 30_000,',
    ms: 30_000,
  },
  {
    path: 'recalculation commit: COMMIT_TX transaction timeout',
    file: 'src/attendance/attendance-recalculation.service.ts',
    source: 'const COMMIT_TX = { maxWait: 5_000, timeout: 60_000 };',
    ms: 60_000,
  },
  {
    path: 'presence-not-confirmed job: transaction timeout',
    file: 'src/attendance-jobs/presence-not-confirmed.job.ts',
    source: '{ maxWait: 10_000, timeout: 30_000 }',
    ms: 30_000,
  },
  {
    path: 'recalculation preview: PREVIEW_TX transaction timeout',
    file: 'src/attendance/attendance-recalculation.service.ts',
    source: 'const PREVIEW_TX = { maxWait: 5_000, timeout: 120_000 };',
    ms: 120_000,
  },
] as const;

/**
 * The series-(b) bound (option C): the SHORTEST configured timeout of those paths, 5 000 ms (the
 * recalculation preview's lock_timeout; a preview waiting that long fails with 55P03). Every
 * scheduler/recalculation/approval/other wait must be STRICTLY below it, hence strictly below
 * every transaction timeout of those paths as well (10 s to 120 s).
 */
export const SCHEDULER_PATH_WAIT_BOUND_MS = Math.min(
  ...SCHEDULER_PATH_TIMEOUTS_MS.map((t) => t.ms),
);

/**
 * The cleanup job (src/attendance-jobs/cleanup.job.ts) runs autocommit DELETEs on expired rows
 * with SKIP LOCKED and has no configured timeout; it does not wait on locks, so it does not move
 * the bound. Listed here for completeness of the series-(b) inventory.
 */
export const SCHEDULER_PATHS_WITHOUT_TIMEOUT = ['cleanup job (autocommit, SKIP LOCKED)'] as const;

/**
 * The kiosk capture and identification transaction timeouts (Prisma interactive transactions).
 * Every value is checked against its source file by the unit spec.
 */
export const KIOSK_PATH_TIMEOUTS_MS = [
  {
    path: 'attendance capture: transaction timeout',
    file: 'src/attendance-capture/attendance-capture.service.ts',
    source: '{ maxWait: 10_000, timeout: 15_000 }',
    ms: 15_000,
  },
  {
    path: 'kiosk identification: transaction timeout',
    file: 'src/kiosk/kiosk-identify.service.ts',
    source: '{ maxWait: 10_000, timeout: 15_000 }',
    ms: 15_000,
  },
] as const;

/**
 * The bound for capture waits behind the scheduler or approvals (option C: "bounded below the
 * transaction timeout"): the shortest kiosk transaction timeout, 15 000 ms, strict.
 */
export const KIOSK_TX_TIMEOUT_MS = Math.min(...KIOSK_PATH_TIMEOUTS_MS.map((t) => t.ms));

/** One ungranted lock seen by the sampler. */
export interface LockWaitSample {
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
  path: WaitPath;
}

/** (a) the waiter is a kiosk transaction; (b) everything else. */
export type WaitPath = 'capture' | 'scheduler-recalculation-other';

const KIOSK_TABLE = /\bkiosk_[a-z_]+/;

/**
 * Classifies a wait by its WAITER: the kiosk capture path (series a) when the waiting backend is a
 * kiosk identification or capture transaction, i.e. it waits for or already holds one of the
 * kiosk advisory classes (the capture takes 7411 first, before its device, token and Person
 * locks; identification takes 7402 right after its device row), or its waiting statement is on a
 * kiosk table (the device FOR SHARE before 7402). Everything else is series (b): the scheduler
 * (consumer, detection jobs, leader), the recalculation, approvals and reads.
 */
export function classifyWait(
  x: Omit<LockWaitSample, 'path'>,
  advisoryClass: number | null,
): WaitPath {
  const capture =
    (advisoryClass !== null && isKioskClass(advisoryClass)) ||
    x.waiterHolds.some(isKioskClass) ||
    KIOSK_TABLE.test(x.waiterQuery);
  return capture ? 'capture' : 'scheduler-recalculation-other';
}

/**
 * The wait's BLOCKER: a kiosk identification or capture transaction (it holds a kiosk advisory
 * class or is executing on a kiosk table), something else, or unknown (the sampler saw no
 * blocker, e.g. it finished between the two catalog reads).
 */
export function blockerKind(
  x: Pick<LockWaitSample, 'blockerHolds' | 'blockerQueries'>,
): 'kiosk' | 'other' | 'unknown' {
  if (x.blockerHolds.some(isKioskClass) || x.blockerQueries.some((q) => KIOSK_TABLE.test(q))) {
    return 'kiosk';
  }
  return x.blockerHolds.length === 0 && x.blockerQueries.length === 0 ? 'unknown' : 'other';
}

/** Option C: which gate (or report) a wait belongs to. */
export type OptionCClass =
  /** Blocker is a kiosk capture/identification (or unknown): gated at 15 ms, either series. */
  | 'kiosk-caused'
  /** Series (b) waiter, non-kiosk blocker: gated strictly below SCHEDULER_PATH_WAIT_BOUND_MS. */
  | 'scheduler-path'
  /** Series (a) waiter behind the scheduler, a recalculation or approvals: reported only. */
  | 'capture-behind-scheduler';

export function optionCClass(x: LockWaitSample): OptionCClass {
  const blocker = blockerKind(x);
  if (blocker !== 'other') return 'kiosk-caused';
  return x.path === 'capture' ? 'capture-behind-scheduler' : 'scheduler-path';
}

/** The percentile definition of the existing specs (test/support/initial-workforce.ts `pct`). */
const pct = (v: readonly number[], p: number): number =>
  [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? 0;
const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * A wait seen by several samples (every 250 ms) counts once, at the longest duration observed (a
 * lower bound of its length).
 */
export function distinctWaits(all: readonly LockWaitSample[]): LockWaitSample[] {
  const distinct = new Map<string, LockWaitSample>();
  for (const x of all) {
    const id = `${x.pid}|${x.waitstart}|${x.locktype}|${x.mode}|${x.object}`;
    const known = distinct.get(id);
    if (!known || x.ms > known.ms) distinct.set(id, x);
  }
  return [...distinct.values()];
}

/** The longest wait of a set, 0 when empty. */
export const maxWaitMs = (v: readonly LockWaitSample[]): number =>
  v.length ? Math.max(...v.map((x) => x.ms)) : 0;

/** Count, max, p95 and the lock types/objects of one series (the report). */
export function waitSeries(all: readonly LockWaitSample[]) {
  const samples = distinctWaits(all);
  const part = (v: LockWaitSample[]) => ({ count: v.length, maxMs: round1(maxWaitMs(v)) });
  const byObject = new Map<
    string,
    { count: number; maxMs: number; waiterQuery: string; blockers: string[] }
  >();
  for (const x of samples) {
    const key = `${x.locktype} ${x.mode} ${x.object}`;
    const e = byObject.get(key) ?? { count: 0, maxMs: 0, waiterQuery: x.waiterQuery, blockers: [] };
    e.count++;
    if (x.ms > e.maxMs) {
      e.maxMs = round1(x.ms);
      e.waiterQuery = x.waiterQuery;
      e.blockers = x.blockerQueries;
    }
    byObject.set(key, e);
  }
  const ms = samples.map((x) => x.ms);
  return {
    sampledObservations: all.length,
    count: samples.length,
    maxMs: round1(maxWaitMs(samples)),
    p95Ms: round1(pct(ms, 0.95)),
    over15Ms: samples.filter((x) => x.ms > KIOSK_CAUSED_WAIT_LIMIT_MS).length,
    byBlocker: {
      kioskCaptureOrIdentify: part(samples.filter((x) => blockerKind(x) === 'kiosk')),
      schedulerRecalculationApprovalOther: part(samples.filter((x) => blockerKind(x) === 'other')),
      unknown: part(samples.filter((x) => blockerKind(x) === 'unknown')),
    },
    objects: [...byObject.entries()]
      .sort((a, b) => b[1].maxMs - a[1].maxMs)
      .map(([lock, e]) => ({ lock, ...e })),
    longest: [...samples]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((x) => ({
        atS: Math.round(x.at / 1000),
        ms: round1(x.ms),
        lock: `${x.locktype} ${x.mode} ${x.object}`,
        waiterHolds: x.waiterHolds,
        waiterQuery: x.waiterQuery,
        blockerHolds: x.blockerHolds,
        blockerQueries: x.blockerQueries,
      })),
  };
}

/**
 * The option C gate inputs: the longest kiosk-caused wait (limit 15 ms, inclusive), the longest
 * scheduler-path wait (strictly below the bound), and the longest capture wait behind the
 * scheduler or approvals (strictly below the kiosk transaction timeout).
 */
export function optionCGates(all: readonly LockWaitSample[]) {
  const samples = distinctWaits(all);
  const of = (c: OptionCClass) => samples.filter((x) => optionCClass(x) === c);
  const kioskCaused = of('kiosk-caused');
  const schedulerPath = of('scheduler-path');
  const captureBehindScheduler = of('capture-behind-scheduler');
  return {
    kioskCaused: {
      count: kioskCaused.length,
      maxMs: maxWaitMs(kioskCaused),
      limitMs: KIOSK_CAUSED_WAIT_LIMIT_MS,
      rule: 'max <= 15 ms (gated)',
    },
    schedulerPath: {
      count: schedulerPath.length,
      maxMs: maxWaitMs(schedulerPath),
      boundMs: SCHEDULER_PATH_WAIT_BOUND_MS,
      rule: `max < ${SCHEDULER_PATH_WAIT_BOUND_MS} ms (gated; shortest configured timeout of those paths: recalculation preview lock_timeout)`,
    },
    captureBehindScheduler: {
      count: captureBehindScheduler.length,
      maxMs: maxWaitMs(captureBehindScheduler),
      boundMs: KIOSK_TX_TIMEOUT_MS,
      rule: `max < ${KIOSK_TX_TIMEOUT_MS} ms (gated; kiosk capture/identification transaction timeout)`,
    },
  };
}
