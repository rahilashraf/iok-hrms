import type { KioskAttendanceState } from '@iok/contracts';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/** The Person's single OPEN physical session (AI2), as capture needs it. */
export interface OpenSessionRow {
  id: string;
  local_date: Date;
  start_at: Date;
  horizon_at: Date;
  max_session_minutes: number;
  long_session_minutes: number | null;
  version: number;
}

/** The open break of that session, if any (AI4). */
export interface OpenBreakRow {
  id: string;
  start_at: Date;
}

export interface AttendanceSnapshot {
  readonly session: OpenSessionRow | null;
  readonly openBreak: OpenBreakRow | null;
  readonly state: KioskAttendanceState;
}

export const NO_ATTENDANCE_STATE: KioskAttendanceState = Object.freeze({
  session: 'NONE',
  sessionStartedAt: null,
  stale: false,
  clockOutAllowed: false,
  break: 'NONE',
  breakStartedAt: null,
});

/**
 * The Person's own physical state (Batch 4.3A; KIOSK-SECURITY §4.6 and §5). With `lock`, the open
 * session and break rows are locked `FOR UPDATE` (callers hold the Person row lock first,
 * CONCURRENCY §3 (4) → (6)). A session is **stale** when it started on an earlier
 * organization-local date or has passed its maximum length (P4-D12); clocking out is allowed only
 * up to the maximum (`end_at ≤ horizon_at`). No end time is ever invented.
 */
export async function loadAttendanceState(
  tx: Tx,
  personId: string,
  now: Date,
  today: string,
  options: { readonly lock: boolean },
): Promise<AttendanceSnapshot> {
  if (!options.lock) {
    // Without locks, the session and its open break in one statement (one snapshot, one round
    // trip). At most one row: one OPEN session per Person and one open break per session (the
    // `timed_sessions_one_open_key` and `session_breaks_one_open_key` unique indexes).
    const rows = await tx.$queryRaw<
      (OpenSessionRow & { break_id: string | null; break_start_at: Date | null })[]
    >`
      SELECT s.id, s.local_date, s.start_at, s.horizon_at, s.max_session_minutes,
             s.long_session_minutes, s.version, b.id AS break_id, b.start_at AS break_start_at
      FROM timed_sessions s
      LEFT JOIN session_breaks b ON b.session_id = s.id AND b.end_at IS NULL
      WHERE s.person_id = ${personId}::uuid AND s.status = 'OPEN'`;
    const row = rows[0];
    if (!row) return { session: null, openBreak: null, state: NO_ATTENDANCE_STATE };
    const { break_id, break_start_at, ...session } = row;
    const openBreak =
      break_id !== null && break_start_at !== null
        ? { id: break_id, start_at: break_start_at }
        : null;
    return { session, openBreak, state: stateOf(session, openBreak, now, today) };
  }
  // With `lock`, the session row first, then its open break (FOR UPDATE cannot lock the
  // nullable side of an outer join).
  const sessions = await tx.$queryRaw<OpenSessionRow[]>`
    SELECT id, local_date, start_at, horizon_at, max_session_minutes, long_session_minutes, version
    FROM timed_sessions WHERE person_id = ${personId}::uuid AND status = 'OPEN' FOR UPDATE`;
  const session = sessions[0] ?? null;
  if (!session) return { session: null, openBreak: null, state: NO_ATTENDANCE_STATE };
  const breaks = await tx.$queryRaw<OpenBreakRow[]>`
    SELECT id, start_at FROM session_breaks
    WHERE session_id = ${session.id}::uuid AND end_at IS NULL FOR UPDATE`;
  const openBreak = breaks[0] ?? null;
  return { session, openBreak, state: stateOf(session, openBreak, now, today) };
}

export function stateOf(
  session: OpenSessionRow,
  openBreak: OpenBreakRow | null,
  now: Date,
  today: string,
): KioskAttendanceState {
  const pastMaximum = now.getTime() > session.horizon_at.getTime();
  const startDate = session.local_date.toISOString().slice(0, 10);
  return {
    session: 'OPEN',
    sessionStartedAt: session.start_at.toISOString(),
    stale: pastMaximum || startDate < today,
    clockOutAllowed: !pastMaximum && now.getTime() > session.start_at.getTime(),
    break: openBreak ? 'OPEN' : 'NONE',
    breakStartedAt: openBreak ? openBreak.start_at.toISOString() : null,
  };
}
