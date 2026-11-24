import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/** The physical-only derivation version (4.3-Q5). Increase when its semantics change. */
export const PHYSICAL_VERSION = 1;

export interface PhysicalDay {
  readonly sessionCount: number;
  readonly closedSessionCount: number;
  readonly physicalMinutes: number;
  readonly breakCount: number;
  readonly breakMinutes: number;
  readonly openSession: boolean;
  readonly unresolvedSession: boolean;
  readonly openBreak: boolean;
}

/**
 * Recompute the physical-only attendance day of one Person and organization-local date, and store
 * it (Batch 4.3B; 4.3-Q5). Called with the Person row locked, so it sees every committed piece of
 * evidence and nothing can change underneath it.
 *
 * Semantics (physical version 1):
 * - sessions are attributed to the local date of their start (S6); VOID sessions are ignored;
 * - `physicalMinutes` is the elapsed time of the CLOSED sessions, from actual instants (an
 *   overnight or daylight-saving session counts its real duration), floored to whole minutes of
 *   the day's total; breaks are NOT subtracted (net time depends on allocation and break
 *   classification: Batch 4.5);
 * - `breakCount` counts every break of those sessions; `breakMinutes` the elapsed time of the
 *   closed ones, unclassified (never paid or unpaid here);
 * - OPEN and UNRESOLVED sessions and open breaks are flags; no end is ever assumed.
 * Repeatable: the result depends only on the immutable evidence and the session rows.
 */
export async function recomputePhysicalDay(
  tx: Tx,
  personId: string,
  localDate: string,
  computedAt: Date,
): Promise<PhysicalDay> {
  const rows = await tx.$queryRaw<
    {
      session_count: number;
      closed_session_count: number;
      closed_ms: string;
      break_count: number;
      break_ms: string;
      open_session: boolean;
      unresolved_session: boolean;
      open_break: boolean;
    }[]
  >`
    WITH s AS (
      SELECT id, status, start_at, end_at FROM timed_sessions
      WHERE person_id = ${personId}::uuid AND local_date = ${localDate}::date AND status <> 'VOID'
    ), b AS (
      SELECT sb.start_at, sb.end_at FROM session_breaks sb JOIN s ON s.id = sb.session_id
    )
    SELECT
      (SELECT count(*) FROM s)::int AS session_count,
      (SELECT count(*) FROM s WHERE status = 'CLOSED')::int AS closed_session_count,
      (SELECT coalesce(sum(extract(epoch FROM end_at - start_at) * 1000), 0)
         FROM s WHERE status = 'CLOSED')::bigint::text AS closed_ms,
      (SELECT count(*) FROM b)::int AS break_count,
      (SELECT coalesce(sum(extract(epoch FROM end_at - start_at) * 1000), 0)
         FROM b WHERE end_at IS NOT NULL)::bigint::text AS break_ms,
      EXISTS (SELECT 1 FROM s WHERE status = 'OPEN') AS open_session,
      EXISTS (SELECT 1 FROM s WHERE status = 'UNRESOLVED') AS unresolved_session,
      EXISTS (SELECT 1 FROM b WHERE end_at IS NULL) AS open_break`;
  const r = rows[0];
  if (!r) throw new Error('physical day query returned no row');
  const day: PhysicalDay = {
    sessionCount: r.session_count,
    closedSessionCount: r.closed_session_count,
    physicalMinutes: Math.floor(Number(r.closed_ms) / 60_000),
    breakCount: r.break_count,
    breakMinutes: Math.floor(Number(r.break_ms) / 60_000),
    openSession: r.open_session,
    unresolvedSession: r.unresolved_session,
    openBreak: r.open_break,
  };
  await tx.$executeRaw`
    INSERT INTO attendance_days (person_id, local_date, physical_version, derivation_state,
      session_count, closed_session_count, physical_minutes, break_count, break_minutes,
      open_session, unresolved_session, open_break, computed_at, created_at, updated_at)
    VALUES (${personId}::uuid, ${localDate}::date, ${PHYSICAL_VERSION}, 'PHYSICAL_ONLY',
            ${day.sessionCount}, ${day.closedSessionCount}, ${day.physicalMinutes},
            ${day.breakCount}, ${day.breakMinutes}, ${day.openSession}, ${day.unresolvedSession},
            ${day.openBreak}, ${computedAt}::timestamptz, ${computedAt}::timestamptz,
            ${computedAt}::timestamptz)
    ON CONFLICT (person_id, local_date) DO UPDATE SET
      physical_version = EXCLUDED.physical_version, derivation_state = EXCLUDED.derivation_state,
      session_count = EXCLUDED.session_count, closed_session_count = EXCLUDED.closed_session_count,
      physical_minutes = EXCLUDED.physical_minutes, break_count = EXCLUDED.break_count,
      break_minutes = EXCLUDED.break_minutes, open_session = EXCLUDED.open_session,
      unresolved_session = EXCLUDED.unresolved_session, open_break = EXCLUDED.open_break,
      computed_at = EXCLUDED.computed_at, updated_at = EXCLUDED.updated_at,
      -- Batch 4.5A: a new physical projection invalidates any earlier full derivation of the day
      -- until the full derivation (in the same transaction, or after a retry) replaces it.
      derivation_version = NULL, derivation_hash = NULL, derived_at = NULL, underivable_code = NULL,
      physical_ms = NULL, net_unique_ms = NULL, unique_scheduled_ms = NULL, unscheduled_ms = NULL,
      ambiguous_ms = NULL, break_paid_ms = NULL, break_unpaid_ms = NULL, break_mixed_ms = NULL,
      break_unclassified_ms = NULL, presence_expected_count = NULL, presence_confirmed_count = NULL,
      presence_flagged_count = NULL`;
  return day;
}
