import type { PrismaService } from '../prisma/prisma.service.js';

export type AttendanceJobName =
  | 'MISSING_CLOCK_OUT_DETECTION'
  | 'PHYSICAL_RECOMPUTE'
  | 'SHORT_LIVED_CLEANUP'
  | 'PRESENCE_NOT_CONFIRMED_DETECTION';

export interface JobOutcome {
  readonly processed: number;
  readonly failed: number;
  /** Aggregate counters only (never Person data). */
  readonly details?: Record<string, number>;
}

/**
 * A non-sensitive error code for durable status (no message text, no identifiers): a
 * PostgreSQL SQLSTATE or Prisma code when available, otherwise the error class.
 */
export function errorCode(error: unknown): string {
  const e = error as { code?: unknown; meta?: { code?: unknown }; name?: unknown };
  const raw =
    (typeof e?.meta?.code === 'string' && e.meta.code) ||
    (typeof e?.code === 'string' && e.code) ||
    (typeof e?.name === 'string' && e.name) ||
    'ERROR';
  const code = `E_${raw}`
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 64);
  return code;
}

/** Durable job status (attendance_job_runs): start, success and failure bookkeeping. */
export class JobRuns {
  constructor(
    private readonly prisma: PrismaService,
    private readonly instanceId: string,
  ) {}

  async started(job: AttendanceJobName, at: Date): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO attendance_job_runs (job, instance_id, last_started_at, updated_at)
      VALUES (${job}, ${this.instanceId}, ${at}::timestamptz, ${at}::timestamptz)
      ON CONFLICT (job) DO UPDATE SET instance_id = EXCLUDED.instance_id,
        last_started_at = EXCLUDED.last_started_at, updated_at = EXCLUDED.updated_at`;
  }

  async succeeded(job: AttendanceJobName, at: Date, outcome: JobOutcome): Promise<void> {
    const details = JSON.stringify(outcome.details ?? {});
    await this.prisma.$executeRaw`
      UPDATE attendance_job_runs SET last_succeeded_at = ${at}::timestamptz,
        last_error = CASE WHEN ${outcome.failed} > 0 THEN last_error ELSE NULL END,
        consecutive_failures = CASE WHEN ${outcome.failed} > 0 THEN consecutive_failures + 1 ELSE 0 END,
        last_processed = ${outcome.processed}, last_failed = ${outcome.failed},
        total_processed = total_processed + ${outcome.processed},
        total_failed = total_failed + ${outcome.failed},
        last_details = ${details}::jsonb, updated_at = ${at}::timestamptz
      WHERE job = ${job}`;
  }

  async failed(job: AttendanceJobName, at: Date, code: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE attendance_job_runs SET last_failed_at = ${at}::timestamptz, last_error = ${code},
        consecutive_failures = consecutive_failures + 1, total_failed = total_failed + 1,
        updated_at = ${at}::timestamptz
      WHERE job = ${job}`;
  }

  /** An item failure inside an otherwise completed run (the error code only). */
  async itemFailed(job: AttendanceJobName, code: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE attendance_job_runs SET last_error = ${code} WHERE job = ${job}`;
  }
}
