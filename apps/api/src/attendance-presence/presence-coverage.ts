import type { Prisma } from '../generated/prisma/client.js';

type Reader = Prisma.TransactionClient;

/**
 * Imam PRESENCE exception, Stage 1 (Owner decisions D1–D3, D6, D7 of 2027-01-01;
 * docs/phase-4/IMAM-PRESENCE-EXCEPTION.md §3): automatic coverage of a scheduled PRESENCE duty
 * by one of the Person's own TIMED sessions.
 *
 * Coverage is **computed, never stored**: no event, confirmation, session, allocation or hour is
 * written, and the TIMED derivation (its results and hashes) never reads it. It is used by the
 * missed-confirmation job (a covered duty raises no prompt), the derivation (a prompt is raised
 * when coverage that suppressed it is removed), the day view (a separate `presenceCoverage`
 * list) and the kiosk choice list (an "Already covered" indicator).
 *
 * The rule (D1 option A, D2 option A, D3 option A), for the duty's scheduled start instant `t`
 * (the anchor: the Person's earliest eligible segment start, the instant the window is measured
 * from) and its published work location `L`:
 * - the session is not VOID (a voided session never covers);
 * - `L` is known and equals the work location of the kiosk device that recorded the session's
 *   clock-in (a manual entry has no device, so its location is unknown and it never covers);
 * - clock-in ≤ `t`, and `t` is inside the session's evidence, inclusive at both ends:
 *   - CLOSED: `t` ≤ clock-out;
 *   - OPEN (provisional): `t` ≤ the evaluation instant and `t` ≤ the recorded horizon;
 *   - UNRESOLVED (missing clock-out): `t` ≤ the session's **last recorded evidence** — the latest
 *     of its clock-in and its breaks' recorded starts and ends — so a forgotten clock-out never
 *     covers later duties; the session's horizon is a maximum, not evidence of presence;
 * - the Person is not on a recorded break at `t` (break start ≤ `t` < break end: start-inclusive,
 *   end-exclusive, so a break explicitly ended exactly at `t` no longer prevents coverage; an open
 *   break has no end; a break closed only by the clock-out, with no recorded return, still
 *   prevents coverage at the clock-out instant), so a Person on break confirms separately (D2;
 *   Owner decisions 2027-01-02).
 * Coverage by an OPEN or UNRESOLVED session is **provisional**: it is re-evaluated when the
 * session is closed, corrected, voided or resolved.
 */

export interface CoverageBreak {
  readonly start: number;
  readonly end: number | null;
  /**
   * Ended only because the session's clock-out closed it (`session_breaks.auto_closed`: its end
   * event is the session's CLOCK_OUT, not a BREAK_END; enforced by the database). The Person never
   * recorded a return from this break, so its end is the clock-out, not a return to duty.
   */
  readonly autoClosed: boolean;
  /** When the break start was recorded (its event's `received_at`). */
  readonly recordedAt: number;
  /** When its end was recorded (the BREAK_END's or auto-closing CLOCK_OUT's `received_at`). */
  readonly endRecordedAt: number | null;
}

export interface CoverageSession {
  readonly id: string;
  readonly status: 'OPEN' | 'CLOSED' | 'UNRESOLVED' | 'VOID';
  readonly start: number;
  readonly end: number | null;
  readonly horizon: number;
  /** The work location of the kiosk device that recorded the clock-in; null when unknown. */
  readonly startLocationId: string | null;
  readonly breaks: readonly CoverageBreak[];
  /** When the row was written (a RECONSTRUCTED replacement is a new row). */
  readonly createdAt: number;
  /** When it became VOID (null while live). */
  readonly voidedAt: number | null;
  /** When it became UNRESOLVED (the detection marker's instant; null otherwise). */
  readonly unresolvedAt: number | null;
  /**
   * When its clock-out was recorded (the end event's `received_at`; null while it has none). A
   * backdated manual clock-out or an accepted missing punch closes an OPEN or UNRESOLVED session
   * in place, so this, not `end`, tells what the session was at an earlier instant.
   */
  readonly closedAt: number | null;
}

/** What a duty needs from its responsibility: the anchor instant and the duty's location. */
export interface CoverageDuty {
  readonly occurrenceId: string;
  readonly anchorStart: Date;
  readonly context: { readonly workLocationId: string | null };
}

export interface PresenceCoverage {
  readonly occurrenceId: string;
  readonly sessionId: string;
  readonly sessionStatus: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
  readonly sessionStart: number;
  readonly sessionEnd: number | null;
  /** The duty's (and the clock-in kiosk's) work location. */
  readonly workLocationId: string;
  /** Covered by an OPEN or UNRESOLVED session: re-evaluated when it is closed or resolved. */
  readonly provisional: boolean;
}

/**
 * The latest recorded evidence of a session with no clock-out: its clock-in and its breaks'
 * recorded starts and ends. The horizon is a maximum length, never evidence. An auto-closed
 * break's end is the clock-out, which a session judged without its clock-out does not have.
 */
export function lastRecordedEvidence(s: Pick<CoverageSession, 'start' | 'breaks'>): number {
  let last = s.start;
  for (const b of s.breaks) {
    last = Math.max(last, b.start, b.autoClosed ? b.start : (b.end ?? b.start));
  }
  return last;
}

/**
 * On a recorded break at `t` (D2; Owner decisions 2027-01-02):
 * - an explicitly ended break covers break start ≤ `t` < break end (start-inclusive,
 *   end-exclusive): a Person whose recorded return is exactly at `t` is back on duty;
 * - an open break (no end) that started at or before `t` counts;
 * - a break closed automatically by the clock-out covers break start ≤ `t` ≤ clock-out: the
 *   Person never returned from it, so a clock-out exactly at `t` does not put them back on duty.
 */
export function onBreakAt(s: Pick<CoverageSession, 'breaks'>, t: number): boolean {
  return s.breaks.some((b) => {
    if (b.start > t) return false;
    if (b.end === null) return true;
    return b.autoClosed ? t <= b.end : t < b.end;
  });
}

/**
 * The session's breaks as they were recorded at instant `c` (D6): a break recorded later did not
 * exist then, and an end recorded later (a backdated BREAK_END, or the clock-out that closed it)
 * was not known, so the break was still open.
 */
function breaksAt(s: CoverageSession, c: number): CoverageSession {
  return {
    ...s,
    breaks: s.breaks
      .filter((b) => b.recordedAt <= c)
      .map((b) =>
        b.end !== null && (b.endRecordedAt === null || b.endRecordedAt > c)
          ? { ...b, end: null, endRecordedAt: null, autoClosed: false }
          : b,
      ),
  };
}

/**
 * Whether the session `s`, in the state `status`, covers the instant `t` at location `location`
 * when evaluated at `now`. Pure.
 */
export function sessionCovers(
  s: CoverageSession,
  status: CoverageSession['status'],
  t: number,
  location: string | null,
  now: number,
): boolean {
  if (status === 'VOID') return false;
  if (location === null || s.startLocationId === null || s.startLocationId !== location) {
    return false;
  }
  if (s.start > t) return false;
  switch (status) {
    case 'CLOSED':
      if (s.end === null || t > s.end) return false;
      break;
    case 'OPEN':
      if (t > now || t > s.horizon) return false;
      break;
    case 'UNRESOLVED':
      if (t > s.horizon || t > lastRecordedEvidence(s)) return false;
      break;
  }
  return !onBreakAt(s, t);
}

/**
 * The live session covering `duty` at `now`, or null (D1–D3). Sessions never overlap (the
 * capture and correction guards), so at most one covers; the earliest is returned if the data
 * ever held two.
 */
export function coverageOf(
  duty: CoverageDuty,
  sessions: readonly CoverageSession[],
  now: Date,
): PresenceCoverage | null {
  const t = duty.anchorStart.getTime();
  const location = duty.context.workLocationId;
  const found = [...sessions]
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
    .find((s) => sessionCovers(s, s.status, t, location, now.getTime()));
  if (!found || found.status === 'VOID' || location === null) return null;
  return {
    occurrenceId: duty.occurrenceId,
    sessionId: found.id,
    sessionStatus: found.status,
    sessionStart: found.start,
    sessionEnd: found.end,
    workLocationId: location,
    provisional: found.status !== 'CLOSED',
  };
}

/**
 * The state session `s` had at instant `c`: CLOSED once its clock-out was recorded (a clock-out
 * with no recorded instant counts as recorded then), else UNRESOLVED once detected, else OPEN.
 */
function stateAt(s: CoverageSession, c: number): Exclude<CoverageSession['status'], 'VOID'> {
  if (s.end !== null && (s.closedAt === null || s.closedAt <= c)) return 'CLOSED';
  if (s.unresolvedAt !== null && s.unresolvedAt <= c) return 'UNRESOLVED';
  return 'OPEN';
}

/**
 * D6 (re-raise after a reviewer closed the prompt): whether some session covered `duty` when the
 * prompt was closed at `closedAt` and has since lost that coverage:
 * - it was voided after `closedAt` (a correction replaces a session by voiding it);
 * - it became UNRESOLVED after `closedAt` (a forgotten clock-out);
 * - it was closed in place after `closedAt` (a backdated manual clock-out or an accepted missing
 *   punch on an OPEN or UNRESOLVED session), so its provisional coverage then no longer holds.
 * The session is judged with the state and breaks it had at `closedAt` (`stateAt`, `breaksAt`).
 * A session or break recorded after `closedAt` was not the reviewer's evidence and is never
 * considered. The caller checks that the
 * duty is not covered now.
 */
export function coverageRemovedSince(
  duty: CoverageDuty,
  sessions: readonly CoverageSession[],
  closedAt: Date,
): boolean {
  const t = duty.anchorStart.getTime();
  const location = duty.context.workLocationId;
  const c = closedAt.getTime();
  return sessions.some((s) => {
    if (s.createdAt > c) return false;
    if (s.status === 'VOID') {
      return (
        s.voidedAt !== null &&
        s.voidedAt > c &&
        sessionCovers(breaksAt(s, c), stateAt(s, c), t, location, c)
      );
    }
    const then = stateAt(s, c);
    if (then === s.status) return false;
    return sessionCovers(breaksAt(s, c), then, t, location, c);
  });
}

/**
 * The Person's sessions whose possible extent (clock-in to the later of the clock-out and the
 * horizon, so a session closed in place before an instant is still loaded for the D6
 * re-evaluation) contains any of `instants`, with the clock-in kiosk's work location and the
 * recorded breaks. One indexed statement (`timed_sessions_person_idx`). VOID sessions are
 * included only with `includeVoid` (the D6 re-raise check); `coverageOf` never counts them.
 */
export async function loadCoverageSessions(
  reader: Reader,
  personId: string,
  instants: readonly Date[],
  options: { readonly includeVoid?: boolean } = {},
): Promise<CoverageSession[]> {
  if (instants.length === 0) return [];
  const lo = new Date(Math.min(...instants.map((d) => d.getTime())));
  const hi = new Date(Math.max(...instants.map((d) => d.getTime())));
  const rows = await reader.$queryRaw<
    {
      id: string;
      status: CoverageSession['status'];
      start_at: Date;
      end_at: Date | null;
      horizon_at: Date;
      start_location: string | null;
      created_at: Date;
      voided_at: Date | null;
      unresolved_at: Date | null;
      closed_at: Date | null;
      breaks: { s: string; e: string | null; a: boolean; rs: string; re: string | null }[];
    }[]
  >`
    SELECT s.id, s.status::text AS status, s.start_at, s.end_at, s.horizon_at,
           ds.work_location_id AS start_location, s.created_at, s.voided_at,
           ue.occurred_at AS unresolved_at, ee.received_at AS closed_at,
           coalesce((SELECT json_agg(json_build_object(
                       's', to_char(b.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       'e', to_char(b.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       'a', b.auto_closed,
                       'rs', to_char(bs.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       're', to_char(be.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                     ORDER BY b.start_at, b.id)
                     FROM session_breaks b
                     JOIN attendance_events bs ON bs.id = b.start_event_id
                     LEFT JOIN attendance_events be ON be.id = b.end_event_id
                     WHERE b.session_id = s.id), '[]'::json) AS breaks
    FROM timed_sessions s
    JOIN attendance_events es ON es.id = s.start_event_id
    LEFT JOIN kiosk_devices ds ON ds.id = es.device_id
    LEFT JOIN attendance_events ue ON ue.id = s.unresolved_event_id
    LEFT JOIN attendance_events ee ON ee.id = s.end_event_id
    WHERE s.person_id = ${personId}::uuid
      AND s.start_at <= ${hi}::timestamptz
      AND greatest(coalesce(s.end_at, s.horizon_at), s.horizon_at) >= ${lo}::timestamptz
      AND (${options.includeVoid === true} OR s.status <> 'VOID')
    ORDER BY s.start_at, s.id`;
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    start: r.start_at.getTime(),
    end: r.end_at ? r.end_at.getTime() : null,
    horizon: r.horizon_at.getTime(),
    startLocationId: r.start_location,
    breaks: r.breaks.map((b) => ({
      start: Date.parse(b.s),
      end: b.e === null ? null : Date.parse(b.e),
      autoClosed: b.a,
      recordedAt: Date.parse(b.rs),
      endRecordedAt: b.re === null ? null : Date.parse(b.re),
    })),
    createdAt: r.created_at.getTime(),
    voidedAt: r.voided_at ? r.voided_at.getTime() : null,
    unresolvedAt: r.unresolved_at ? r.unresolved_at.getTime() : null,
    closedAt: r.closed_at ? r.closed_at.getTime() : null,
  }));
}

/** The coverage of each duty (by occurrence) at `now`, loading the sessions once. */
export async function coverageFor(
  reader: Reader,
  personId: string,
  duties: readonly CoverageDuty[],
  now: Date,
): Promise<Map<string, PresenceCoverage>> {
  const located = duties.filter((d) => d.context.workLocationId !== null);
  if (located.length === 0) return new Map();
  const sessions = await loadCoverageSessions(
    reader,
    personId,
    located.map((d) => d.anchorStart),
  );
  const out = new Map<string, PresenceCoverage>();
  for (const d of located) {
    const c = coverageOf(d, sessions, now);
    if (c) out.set(d.occurrenceId, c);
  }
  return out;
}
