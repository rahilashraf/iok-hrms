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
  const sessions = options.lock
    ? await tx.$queryRaw<OpenSessionRow[]>`
        SELECT id, local_date, start_at, horizon_at, max_session_minutes, long_session_minutes, version
        FROM timed_sessions WHERE person_id = ${personId}::uuid AND status = 'OPEN' FOR UPDATE`
    : await tx.$queryRaw<OpenSessionRow[]>`
        SELECT id, local_date, start_at, horizon_at, max_session_minutes, long_session_minutes, version
        FROM timed_sessions WHERE person_id = ${personId}::uuid AND status = 'OPEN'`;
  const session = sessions[0] ?? null;
  if (!session) return { session: null, openBreak: null, state: NO_ATTENDANCE_STATE };
  const breaks = options.lock
    ? await tx.$queryRaw<OpenBreakRow[]>`
        SELECT id, start_at FROM session_breaks
        WHERE session_id = ${session.id}::uuid AND end_at IS NULL FOR UPDATE`
    : await tx.$queryRaw<OpenBreakRow[]>`
        SELECT id, start_at FROM session_breaks
        WHERE session_id = ${session.id}::uuid AND end_at IS NULL`;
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
