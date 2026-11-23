import { raiseException } from '../attendance/attendance-exceptions.js';
import { datesBetween } from '../attendance/policy-resolution.js';
import { requestRecompute } from '../attendance/recompute-requests.js';
import type { AuditService } from '../audit/audit.service.js';
import type { Clock } from '../common/clock.js';
import { localDate } from '../common/local-date.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { type JobOutcome, errorCode } from './job-runs.js';

/** SYSTEM audit actor label of the attendance jobs. */
export const JOBS_ACTOR = { type: 'SYSTEM', label: 'attendance-jobs' } as const;

const dateOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Missing clock-out detection (P4-D22; P4-D12; AT13; Batch 4.3B decision 4.3B-D3).
 *
 * An OPEN session whose recorded horizon has passed (`horizon_at = start + the maximum captured
 * at its start`, never current policy) becomes UNRESOLVED:
 * - in one transaction per session, the Person row is locked (`FOR NO KEY UPDATE`) and the
 *   session re-read `FOR UPDATE`; if it is no longer OPEN, or not overdue, nothing happens (a
 *   clock-out or start-new that committed first wins);
 * - a SYSTEM `SESSION_UNRESOLVED` event is appended at the detection instant; the session
 *   becomes UNRESOLVED with its horizon unchanged; `MISSING_CLOCK_OUT` (BLOCKS_APPROVAL) and, for
 *   an open break, `BREAK_END_MISSING` are raised or kept (deduplicated); recompute requests are
 *   written for every date the session touched and the event's date; a SYSTEM audit row records
 *   it. No CLOCK_OUT and no end time is ever invented.
 * A repeated run finds nothing (the session is no longer OPEN).
 */
/** At most this many candidate batches per run (bounded work per tick). */
const MAX_DETECTION_BATCHES = 20;

export class MissingClockOutJob {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly batchSize: number,
  ) {}

  async run(onItemError?: (code: string) => Promise<void>): Promise<JobOutcome> {
    const now = this.clock.now();
    let processed = 0;
    let failed = 0;
    let seen = 0;
    // Sessions that could not be resolved this run (waiting for later evidence, or failed) are
    // skipped, so they never block the overdue sessions behind them (review L4). Bounded.
    const skipped: string[] = [];
    for (let batch = 0; batch < MAX_DETECTION_BATCHES; batch++) {
      const candidates = await this.prisma.$queryRaw<{ id: string; person_id: string }[]>`
        SELECT id, person_id FROM timed_sessions
        WHERE status = 'OPEN' AND horizon_at < ${now}::timestamptz
          AND NOT (id = ANY(${skipped}::uuid[]))
        ORDER BY horizon_at, id LIMIT ${this.batchSize}`;
      for (const c of candidates) {
        seen++;
        try {
          if (await this.resolveOne(c.id, c.person_id)) processed++;
          else skipped.push(c.id);
        } catch (error) {
          failed++;
          skipped.push(c.id);
          await onItemError?.(errorCode(error));
        }
      }
      if (candidates.length < this.batchSize) break;
    }
    return { processed, failed, details: { candidates: seen } };
  }

  /** Mark one overdue session UNRESOLVED; false when it no longer qualifies. */
  async resolveOne(sessionId: string, personId: string): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
        const now = this.clock.now();
        const rows = await tx.$queryRaw<
          { id: string; local_date: Date; start_at: Date; horizon_at: Date }[]
        >`
          SELECT id, local_date, start_at, horizon_at FROM timed_sessions
          WHERE id = ${sessionId}::uuid AND person_id = ${personId}::uuid AND status = 'OPEN'
          FOR UPDATE`;
        const session = rows[0];
        if (!session || session.horizon_at.getTime() >= now.getTime()) return false;
        const org = await tx.$queryRaw<{ tz: string }[]>`
          SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
        const tz = org[0]?.tz ?? 'America/Toronto';
        const today = localDate(now, tz);
        const eventId = uuid7(now.getTime());
        // The marker is written only after every earlier piece of the Person's evidence (the
        // same per-Person ordering capture uses); otherwise it waits for the next run.
        const inserted = await tx.$executeRaw`
          INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
            local_date, policy_revision_ids)
          SELECT ${eventId}::uuid, ${personId}::uuid, 'SESSION_UNRESOLVED', 'SYSTEM',
                 ${now}::timestamptz, ${now}::timestamptz, ${today}::date, '{}'::uuid[]
          WHERE NOT EXISTS (
            SELECT 1 FROM attendance_events e
            WHERE e.person_id = ${personId}::uuid AND e.occurred_at >= ${now}::timestamptz)`;
        if (inserted === 0) return false;
        await tx.$executeRaw`
          UPDATE timed_sessions SET status = 'UNRESOLVED', unresolved_event_id = ${eventId}::uuid,
                 version = version + 1, updated_at = ${now}::timestamptz
          WHERE id = ${sessionId}::uuid`;
        const startDate = dateOf(session.local_date);
        await raiseException(tx, {
          personId,
          type: 'MISSING_CLOCK_OUT',
          localDate: startDate,
          sessionId,
          eventId,
          dedupe: `MISSING_CLOCK_OUT:${sessionId}:${session.horizon_at.toISOString()}`,
          details: { cause: 'MAXIMUM_EXCEEDED' },
          now,
        });
        const open = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM session_breaks WHERE session_id = ${sessionId}::uuid AND end_at IS NULL`;
        for (const b of open) {
          await raiseException(tx, {
            personId,
            type: 'BREAK_END_MISSING',
            localDate: startDate,
            sessionId,
            breakId: b.id,
            eventId,
            dedupe: `BREAK_END_MISSING:${b.id}`,
            details: { cause: 'SESSION_UNRESOLVED' },
            now,
          });
        }
        await requestRecompute(tx, {
          personId,
          dates: [...datesBetween(startDate, localDate(session.horizon_at, tz)), today],
          eventId,
          now,
        });
        await this.audit.record(
          {
            action: 'attendance.session.unresolved',
            actor: JOBS_ACTOR,
            subject: { type: 'attendance_session', id: sessionId },
            details: { cause: 'MAXIMUM_EXCEEDED', eventId },
            source: 'SYSTEM',
          },
          tx,
        );
        return true;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }
}
