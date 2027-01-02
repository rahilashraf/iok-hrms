import { raiseException } from '../attendance/attendance-exceptions.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  type CoverageSession,
  coverageOf,
  coverageRemovedSince,
  loadCoverageSessions,
} from './presence-coverage.js';
import { type PresenceResponsibility, liveConfirmations } from './presence-responsibilities.js';

type Tx = Prisma.TransactionClient;

/** The missed-confirmation job's watermark row (attendance-jobs/presence-not-confirmed.job.ts). */
const DETECTION_JOB = 'PRESENCE_NOT_CONFIRMED_DETECTION';

/** The dedupe key the missed-confirmation job raises a prompt under. */
export const notConfirmedKey = (personId: string, r: PresenceResponsibility): string =>
  `PRESENCE_NOT_CONFIRMED:${personId}:${r.occurrenceId}:${r.fingerprint.toString('hex')}`;

/**
 * Imam PRESENCE exception, Stage 1 (D1, D6 option A): re-evaluate the missed-confirmation prompt
 * of duties whose coverage by a TIMED session may have been removed. Run by the derivation, under
 * the Person lock, in the transaction that acknowledges the Person-day's recompute request; every
 * correction, void, accepted missing punch, missing-clock-out detection and clock-out queues one,
 * so the prompt follows the evidence without a new job, queue or migration.
 *
 * A prompt is raised for a responsibility when ALL hold:
 * - its window has closed, it started after the job's activation boundary, and its policy asks
 *   for the prompt. The job's watermark is NOT required: the job commits each Person-day before
 *   it advances the watermark for the whole chunk, so a recompute in between would otherwise see
 *   an examined duty as unexamined and the prompt would be lost (review finding M2). The job and
 *   the derivation raise under the same dedupe key, so neither raises it twice;
 * - no live (CONFIRMED or FLAGGED) confirmation exists;
 * - no live session covers it now (`coverageOf`);
 * - some session of the Person (live or VOID) started at or before its scheduled start and could
 *   have reached it (its clock-out or, if later, its horizon): the re-evaluation is about TIMED
 *   coverage only, so a Person with no timed evidence there keeps the job's outcome. The horizon
 *   keeps a session closed in place before the start (a backdated manual clock-out or an
 *   accepted missing punch on an OPEN session, review finding H1) a candidate;
 * - no prompt for the occurrence is OPEN.
 * It is raised under the job's own dedupe key, so the job and the derivation never raise it
 * twice. Its details carry `cause: TIMED_COVERAGE_REMOVED` when the job had already examined the
 * duty (its watermark is past the window close) or when it is raised again; otherwise the
 * derivation only raises what the job is about to raise, with the job's details. If a reviewer
 * already RESOLVED or DISMISSED that prompt (for example as obsolete once a correction
 * established coverage, D6), it is raised again only when coverage the reviewer could rely on
 * has been removed since (`coverageRemovedSince`: a session that covered it at the reviewer's
 * decision was later voided, became unresolved or was closed in place before the start), under a
 * key chained to the closed prompt (`…:R:<closed prompt id>`), so each removal raises it once.
 *
 * Nothing else changes: no event, confirmation, session or hour is written, and the derivation's
 * results and hashes do not read coverage (D7). Returns the number of prompts raised.
 */
export async function reevaluatePresencePrompts(
  tx: Tx,
  personId: string,
  responsibilities: readonly PresenceResponsibility[],
  at: Date,
): Promise<number> {
  const eligible = responsibilities.filter(
    (r) => r.notConfirmedException && r.windowClosesAt.getTime() <= at.getTime(),
  );
  if (eligible.length === 0) return 0;
  const state = await tx.$queryRaw<{ activated_at: Date; watermark: Date }[]>`
    SELECT activated_at, watermark FROM attendance_job_watermarks WHERE job = ${DETECTION_JOB}`;
  const w = state[0];
  if (!w) return 0;
  const afterActivation = eligible.filter(
    (r) => r.anchorStart.getTime() >= w.activated_at.getTime(),
  );
  if (afterActivation.length === 0) return 0;
  const confirmed = await liveConfirmations(
    tx,
    personId,
    afterActivation.map((r) => r.occurrenceId),
  );
  const due = afterActivation.filter((r) => !confirmed.has(r.occurrenceId));
  if (due.length === 0) return 0;
  const sessions = await loadCoverageSessions(
    tx,
    personId,
    due.map((r) => r.anchorStart),
    { includeVoid: true },
  );
  const reaches = (s: CoverageSession, t: number) =>
    s.start <= t && t <= Math.max(s.end ?? s.horizon, s.horizon);
  const candidates = due.filter((r) => sessions.some((s) => reaches(s, r.anchorStart.getTime())));
  if (candidates.length === 0) return 0;
  const live = sessions.filter((s) => s.status !== 'VOID');
  const prompts = await tx.$queryRaw<
    {
      id: string;
      occurrence_id: string;
      dedupe_key: string;
      status: string;
      resolved_at: Date | null;
    }[]
  >`
    SELECT id, occurrence_id, dedupe_key, status::text AS status, resolved_at
    FROM attendance_exceptions
    WHERE person_id = ${personId}::uuid AND type = 'PRESENCE_NOT_CONFIRMED'
      AND occurrence_id = ANY(${candidates.map((r) => r.occurrenceId)}::uuid[])`;
  let raised = 0;
  for (const r of candidates) {
    if (coverageOf(r, live, at)) continue;
    const mine = prompts.filter((p) => p.occurrence_id === r.occurrenceId);
    if (mine.some((p) => p.status === 'OPEN')) continue;
    const base = notConfirmedKey(personId, r);
    const closed = mine
      .filter(
        (p) =>
          (p.status === 'RESOLVED' || p.status === 'DISMISSED') &&
          p.resolved_at !== null &&
          (p.dedupe_key === base || p.dedupe_key.startsWith(`${base}:R:`)),
      )
      .sort(
        (a, b) => b.resolved_at!.getTime() - a.resolved_at!.getTime() || b.id.localeCompare(a.id),
      );
    const latest = closed[0];
    let dedupe = base;
    if (latest) {
      if (!coverageRemovedSince(r, sessions, latest.resolved_at!)) continue;
      dedupe = `${base}:R:${latest.id}`;
    }
    const inserted = await raiseException(tx, {
      personId,
      type: 'PRESENCE_NOT_CONFIRMED',
      localDate: r.localDate,
      occurrenceId: r.occurrenceId,
      ownerProgramId: r.ownerProgramId,
      dedupe,
      details:
        latest || r.windowClosesAt.getTime() <= w.watermark.getTime()
          ? { role: r.role, cause: 'TIMED_COVERAGE_REMOVED' }
          : { role: r.role },
      now: at,
    });
    if (inserted) raised++;
  }
  return raised;
}
