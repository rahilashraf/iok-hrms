import { raiseException } from '../attendance/attendance-exceptions.js';
import { coverageFor } from '../attendance-presence/presence-coverage.js';
import {
  liveConfirmations,
  presenceResponsibilities,
} from '../attendance-presence/presence-responsibilities.js';
import type { Clock } from '../common/clock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type JobOutcome, errorCode } from './job-runs.js';

export const PRESENCE_DETECTION_JOB = 'PRESENCE_NOT_CONFIRMED_DETECTION';
/** Window-close instants are examined in chunks of this length (bounded work per transaction). */
export const PRESENCE_DETECTION_CHUNK_MS = 60 * 60_000;
/** At most this many chunks per run: a long outage is caught up over several ticks, never skipped. */
export const PRESENCE_DETECTION_MAX_CHUNKS = 48;
/** The largest window after a scheduled start a policy may set (contract: 720 minutes). */
const MAX_WINDOW_AFTER_MS = 720 * 60_000;

/**
 * Missing presence-confirmation detection (Batch 4.4; Owner decision 4.4-Q5; ARCHITECTURE §6).
 *
 * Progress is durable: `attendance_job_watermarks` holds the activation boundary (the 4.4
 * migration instant — responsibilities that started earlier are never reported) and the
 * window-close instant up to which every eligible responsibility has been examined. Each run
 * advances it in one-hour chunks, at most {@link PRESENCE_DETECTION_MAX_CHUNKS} per run, so after a
 * scheduler outage the missed period is processed (the seven-day operational window is a
 * capacity target, not a cut-off: nothing unprocessed is ever skipped).
 *
 * For a chunk `(from, to]`:
 * 1. candidate Person-days (one indexed query): the holders and published substitutes of
 *    published live duties whose segments can start between `from − 12 h` (the largest
 *    window-after) and `to`;
 * 2. per Person-day, its own transaction: the Person row `FOR NO KEY UPDATE` (the capture and
 *    publication serialization point), the published PRESENCE responsibilities re-derived from
 *    published state and the historical policy (cancelled, released, uncovered and non-PRESENCE
 *    duties never appear), and for each one whose window closed in `(from, to]` after
 *    activation, with `notConfirmedException` on and no live confirmation: a REVIEW
 *    `PRESENCE_NOT_CONFIRMED` exception, deduplicated per (Person, occurrence, expectation
 *    fingerprint). No event is written; no confirmation is invented; it is a review prompt.
 *    A duty covered by one of the Person's own TIMED sessions at its location (Imam PRESENCE
 *    exception, D1–D3; `presence-coverage.ts`) raises none;
 * 3. the watermark moves to `to` only when every Person-day of the chunk succeeded, and only from
 *    the value this run read (a concurrent instance cannot move it twice or backwards). A failure
 *    stops the run; the next tick retries the same chunk (idempotent through the dedupe key).
 */
export class PresenceNotConfirmedJob {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async run(onItemError?: (code: string) => Promise<void>): Promise<JobOutcome> {
    let processed = 0;
    let candidates = 0;
    let chunks = 0;
    for (let i = 0; i < PRESENCE_DETECTION_MAX_CHUNKS; i++) {
      const state = await this.prisma.$queryRaw<{ activated_at: Date; watermark: Date }[]>`
        SELECT activated_at, watermark FROM attendance_job_watermarks
        WHERE job = ${PRESENCE_DETECTION_JOB}`;
      const s = state[0];
      if (!s) break;
      const now = this.clock.now();
      const from = s.watermark;
      const to = new Date(Math.min(now.getTime(), from.getTime() + PRESENCE_DETECTION_CHUNK_MS));
      if (to.getTime() <= from.getTime()) break;
      const pairs = await this.candidates(s.activated_at, from, to);
      candidates += pairs.length;
      for (const p of pairs) {
        try {
          processed += await this.detectOne(p.person_id, p.date, s.activated_at, from, to);
        } catch (error) {
          await onItemError?.(errorCode(error));
          return { processed, failed: 1, details: { candidates, chunks } };
        }
      }
      await this.prisma.$executeRaw`
        UPDATE attendance_job_watermarks SET watermark = ${to}::timestamptz, updated_at = now()
        WHERE job = ${PRESENCE_DETECTION_JOB} AND watermark = ${from}::timestamptz`;
      chunks++;
    }
    return { processed, failed: 0, details: { candidates, chunks } };
  }

  /** The Person-days that may hold a responsibility whose window closes in `(from, to]`. */
  async candidates(
    activatedAt: Date,
    from: Date,
    to: Date,
  ): Promise<{ person_id: string; date: string }[]> {
    const lo = new Date(Math.max(from.getTime() - MAX_WINDOW_AFTER_MS, activatedAt.getTime()));
    return this.prisma.$queryRaw<{ person_id: string; date: string }[]>`
      SELECT DISTINCT x.person_id, to_char(x.local_date, 'YYYY-MM-DD') AS date FROM (
        SELECT o.person_id, r.local_date
        FROM shift_occurrences o
        JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
        WHERE o.published_live AND o.published_start_at <= ${to}::timestamptz
          AND o.published_end_at > ${lo}::timestamptz
          AND o.published_start_at > ${from}::timestamptz - interval '2 days'
          -- A prefilter only (re-checked under the Person lock): already confirmed is not due.
          AND NOT EXISTS (SELECT 1 FROM presence_confirmations p
                          WHERE p.person_id = o.person_id AND p.occurrence_id = o.id
                            AND p.status IN ('CONFIRMED', 'FLAGGED'))
        UNION
        SELECT c.substitute_person_id, r.local_date
        FROM shift_occurrences o
        JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
        JOIN coverage_assignments c ON c.occurrence_id = o.id AND c.published_status = 'CONFIRMED'
        WHERE o.published_live AND o.published_start_at <= ${to}::timestamptz
          AND o.published_end_at > ${lo}::timestamptz
          AND o.published_start_at > ${from}::timestamptz - interval '2 days'
          AND NOT EXISTS (SELECT 1 FROM presence_confirmations p
                          WHERE p.person_id = c.substitute_person_id AND p.occurrence_id = o.id
                            AND p.status IN ('CONFIRMED', 'FLAGGED'))
      ) x
      ORDER BY x.person_id, date`;
  }

  /** Detect one Person-day under the Person lock; returns the number of exceptions raised. */
  async detectOne(
    personId: string,
    date: string,
    activatedAt: Date,
    from: Date,
    to: Date,
  ): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
        const now = this.clock.now();
        const due = (await presenceResponsibilities(tx, personId, date, date)).filter(
          (r) =>
            r.notConfirmedException &&
            r.anchorStart.getTime() >= activatedAt.getTime() &&
            r.windowClosesAt.getTime() > from.getTime() &&
            r.windowClosesAt.getTime() <= to.getTime() &&
            r.windowClosesAt.getTime() <= now.getTime(),
        );
        if (due.length === 0) return 0;
        const confirmed = await liveConfirmations(
          tx,
          personId,
          due.map((r) => r.occurrenceId),
        );
        // Imam PRESENCE exception, Stage 1 (D1–D3): a duty covered by one of the Person's own
        // TIMED sessions at the same location raises no prompt. Coverage is computed here, never
        // stored; a provisional (open-session) coverage that is later removed is re-evaluated by
        // the derivation (`reevaluatePresencePrompts`).
        const covered = await coverageFor(
          tx,
          personId,
          due.filter((r) => !confirmed.has(r.occurrenceId)),
          now,
        );
        let raised = 0;
        for (const r of due) {
          if (confirmed.has(r.occurrenceId) || covered.has(r.occurrenceId)) continue;
          const inserted = await raiseException(tx, {
            personId,
            type: 'PRESENCE_NOT_CONFIRMED',
            localDate: r.localDate,
            occurrenceId: r.occurrenceId,
            ownerProgramId: r.ownerProgramId,
            dedupe: `PRESENCE_NOT_CONFIRMED:${personId}:${r.occurrenceId}:${r.fingerprint.toString('hex')}`,
            details: { role: r.role },
            now,
          });
          if (inserted) raised++;
        }
        return raised;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }
}
