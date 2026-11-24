import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type AttendanceJobsStatus, ATTENDANCE_JOB_NAMES } from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CleanupJob } from './cleanup.job.js';
import { JOB_LEADER_LOCK, JobLeader } from './job-leader.js';
import { type AttendanceJobName, type JobOutcome, JobRuns, errorCode } from './job-runs.js';
import { MissingClockOutJob } from './missing-clock-out.job.js';
import { PhysicalRecomputeJob } from './physical-recompute.job.js';
import { PresenceNotConfirmedJob } from './presence-not-confirmed.job.js';

/** Waiting for a running tick at shutdown is bounded. */
const SHUTDOWN_WAIT_MS = 30_000;

/**
 * The in-process attendance scheduler (Batch 4.3B; P4-D22 option a).
 *
 * Every `ATTENDANCE_JOBS_INTERVAL_MS` (15 minutes by default) each API instance tries to become
 * the leader ({@link JobLeader}: a session-level advisory lock on a dedicated connection). Only
 * the leader runs, in order: missing clock-out detection, missing presence-confirmation detection
 * (Batch 4.4), the physical recompute consumer (which also reconciles presence confirmations with
 * later publications, 4.4-Q1) and the short-lived-data cleanup. Ticks never overlap (the next one is scheduled after the current one
 * ends), every job works in bounded batches of short per-item transactions, and a failure is
 * recorded (aggregate status, non-sensitive codes) and logged without stopping the API or the
 * other jobs. Disabled by default under NODE_ENV=test.
 */
@Injectable()
export class AttendanceJobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('AttendanceJobs');
  readonly instanceId = randomUUID();
  private readonly leader: JobLeader;
  private readonly runs: JobRuns;
  readonly detection: MissingClockOutJob;
  readonly recompute: PhysicalRecomputeJob;
  readonly cleanup: CleanupJob;
  readonly presenceDetection: PresenceNotConfirmedJob;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    const batch = config.attendanceJobs.batchSize;
    this.leader = new JobLeader(config.database.url);
    this.runs = new JobRuns(prisma, this.instanceId);
    this.detection = new MissingClockOutJob(prisma, clock, audit, batch);
    this.recompute = new PhysicalRecomputeJob(prisma, clock, batch);
    this.cleanup = new CleanupJob(prisma, clock, batch);
    this.presenceDetection = new PresenceNotConfirmedJob(prisma, clock);
  }

  onApplicationBootstrap(): void {
    if (!this.config.attendanceJobs.enabled) return;
    this.schedule();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.current) {
      await Promise.race([
        this.current,
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS)),
      ]);
    }
    await this.leader.release();
  }

  isLeader(): boolean {
    return this.leader.isLeader();
  }

  /** One scheduler tick: become (or stay) the leader, then run every job. Never throws. */
  async tick(): Promise<boolean> {
    if (this.current) return false;
    const run = (async () => {
      if (!(await this.leader.acquire())) return;
      // Leadership is re-checked between jobs: a lost lock connection stops the run (the jobs
      // are concurrency-safe regardless, so an overlap is only wasted work).
      await this.runAll(() => this.leader.isLeader());
    })();
    this.current = run.catch((error: unknown) => {
      this.logger.error({ event: 'attendance.jobs.tick_failed', code: errorCode(error) });
    });
    try {
      await this.current;
    } finally {
      this.current = null;
    }
    return this.leader.isLeader();
  }

  /** Run every job once, recording each (also used directly by the tests). */
  async runAll(
    proceed: () => boolean = () => true,
  ): Promise<Record<AttendanceJobName, JobOutcome | null>> {
    const MISSING_CLOCK_OUT_DETECTION = proceed()
      ? await this.runJob('MISSING_CLOCK_OUT_DETECTION', (onItem) => this.detection.run(onItem))
      : null;
    const PRESENCE_NOT_CONFIRMED_DETECTION = proceed()
      ? await this.runJob('PRESENCE_NOT_CONFIRMED_DETECTION', (onItem) =>
          this.presenceDetection.run(onItem),
        )
      : null;
    const PHYSICAL_RECOMPUTE = proceed()
      ? await this.runJob('PHYSICAL_RECOMPUTE', (onItem) => this.recompute.run(onItem))
      : null;
    const SHORT_LIVED_CLEANUP = proceed()
      ? await this.runJob('SHORT_LIVED_CLEANUP', () => this.cleanup.run())
      : null;
    return {
      MISSING_CLOCK_OUT_DETECTION,
      PRESENCE_NOT_CONFIRMED_DETECTION,
      PHYSICAL_RECOMPUTE,
      SHORT_LIVED_CLEANUP,
    };
  }

  async runJob(
    job: AttendanceJobName,
    work: (onItemError: (code: string) => Promise<void>) => Promise<JobOutcome>,
  ): Promise<JobOutcome | null> {
    try {
      await this.runs.started(job, this.clock.now());
      const outcome = await work(async (code) => {
        this.logger.warn({ event: 'attendance.jobs.item_failed', job, code });
        await this.runs.itemFailed(job, code);
      });
      await this.runs.succeeded(job, this.clock.now(), outcome);
      return outcome;
    } catch (error) {
      const code = errorCode(error);
      this.logger.error({ event: 'attendance.jobs.run_failed', job, code });
      try {
        await this.runs.failed(job, this.clock.now(), code);
      } catch {
        // The database is unavailable: the next tick retries; nothing was acknowledged.
      }
      return null;
    }
  }

  /** Aggregate status (4.3B-D5): no Person identifiers, events, assignments or secrets. */
  async status(): Promise<AttendanceJobsStatus> {
    const now = this.clock.now();
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const runs = await this.prisma.attendanceJobRun.findMany();
    const byJob = new Map(runs.map((r) => [r.job, r]));
    const [backlog] = await this.prisma.$queryRaw<
      { pending: number; oldest: Date | null; retrying: number }[]
    >`
      SELECT count(*)::int AS pending, min(created_at) AS oldest,
             count(*) FILTER (WHERE physical_attempts > 0)::int AS retrying
      FROM attendance_recompute_requests
      WHERE processed_at IS NULL AND physical_generation > physical_processed_generation`;
    const [derivation] = await this.prisma.$queryRaw<
      { pending: number; oldest: Date | null; retrying: number; underivable: number }[]
    >`
      SELECT count(*)::int AS pending, min(created_at) AS oldest,
             count(*) FILTER (WHERE physical_attempts > 0)::int AS retrying,
             (SELECT count(*)::int FROM attendance_days WHERE derivation_state = 'UNDERIVABLE') AS underivable
      FROM attendance_recompute_requests WHERE processed_at IS NULL`;
    const [overdue] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM timed_sessions
      WHERE status = 'OPEN' AND horizon_at < ${now}::timestamptz`;
    const [lock] = await this.prisma.$queryRaw<{ held: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
                     AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                     AND classid = ${JOB_LEADER_LOCK.classId}::oid
                     AND objid = ${JOB_LEADER_LOCK.key}::oid) AS held`;
    const counters = (value: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
        }
      }
      return out;
    };
    return {
      generatedAt: now.toISOString(),
      leadership: {
        leaderPresent: lock?.held === true,
        thisInstance: this.leader.isLeader(),
        schedulerEnabled: this.config.attendanceJobs.enabled,
      },
      jobs: ATTENDANCE_JOB_NAMES.map((job) => {
        const r = byJob.get(job);
        return {
          job,
          lastStartedAt: iso(r?.lastStartedAt ?? null),
          lastSucceededAt: iso(r?.lastSucceededAt ?? null),
          lastFailedAt: iso(r?.lastFailedAt ?? null),
          lastError: r?.lastError ?? null,
          consecutiveFailures: r?.consecutiveFailures ?? 0,
          lastProcessed: r?.lastProcessed ?? 0,
          lastFailed: r?.lastFailed ?? 0,
          totalProcessed: Number(r?.totalProcessed ?? 0),
          totalFailed: Number(r?.totalFailed ?? 0),
          details: counters(r?.lastDetails),
        };
      }),
      physicalBacklog: {
        pending: backlog?.pending ?? 0,
        oldestPendingAt: iso(backlog?.oldest ?? null),
        retrying: backlog?.retrying ?? 0,
      },
      derivationBacklog: {
        pending: derivation?.pending ?? 0,
        oldestPendingAt: iso(derivation?.oldest ?? null),
        retrying: derivation?.retrying ?? 0,
        underivableDays: derivation?.underivable ?? 0,
      },
      overdueOpenSessions: overdue?.n ?? 0,
    };
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule());
    }, this.config.attendanceJobs.intervalMs);
    this.timer.unref();
  }
}
