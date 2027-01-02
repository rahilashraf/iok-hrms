import type { AttendanceDayView } from '@iok/contracts';
import {
  type Interval,
  intersect,
  measure,
  subtract,
  union,
} from '../attendance-derivation/intervals.js';

/**
 * Batch 4.5B-2: the attendance day view, built from stored rows only (pure; unit-tested).
 *
 * Every fact comes from one REPEATABLE READ snapshot taken by the service. Nothing is derived
 * anew: the stored derivation is shown as it is (Q13), with `null` where the stored state has
 * no value. Visibility (FULL or CLIPPED) is decided by the service from the reader's route:
 * FULL for SELF and ORGANIZATION only; every PROGRAM or ASSIGNED_PEOPLE reader is CLIPPED.
 */

export type DayState = 'PHYSICAL_ONLY' | 'PROVISIONAL' | 'FULL' | 'UNDERIVABLE';

export interface DayRow {
  readonly state: DayState;
  readonly version: number | null;
  readonly derivedAt: Date | null;
  readonly underivableCode: string | null;
  readonly hash: Buffer | null;
  readonly sessionCount: number;
  readonly closedSessionCount: number;
  readonly physicalMinutes: number;
  readonly openSession: boolean;
  readonly unresolvedSession: boolean;
  readonly physicalMs: number | null;
  readonly netUniqueMs: number | null;
  readonly uniqueScheduledMs: number | null;
  readonly unscheduledMs: number | null;
  readonly ambiguousMs: number | null;
  readonly breakPaidMs: number | null;
  readonly breakUnpaidMs: number | null;
  readonly breakMixedMs: number | null;
  readonly breakUnclassifiedMs: number | null;
  readonly presenceExpected: number | null;
  readonly presenceConfirmed: number | null;
  readonly presenceFlagged: number | null;
}

export interface AssignmentDayRow {
  readonly assignmentId: string;
  readonly state: DayState;
  readonly hash: Buffer | null;
  readonly attributedMs: number | null;
  readonly attributedScheduledMs: number | null;
  readonly paidBreakMs: number | null;
  readonly unpaidBreakMs: number | null;
  readonly presenceExpected: number | null;
  readonly presenceConfirmed: number | null;
  readonly presenceFlagged: number | null;
}

export interface AllocationRow {
  readonly ownerDate: string;
  readonly localDate: string;
  readonly sessionId: string;
  readonly start: number;
  readonly end: number;
  readonly role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED' | 'DECIDED';
  readonly assignmentId: string | null;
  /** The occurrence's frozen published program (NULL for UNSCHEDULED). */
  readonly programId: string | null;
  readonly occurrenceId: string | null;
  readonly netMs: number;
  readonly paidBreakMs: number;
  readonly unpaidBreakMs: number;
  readonly unclassifiedBreakMs: number;
  readonly overlapStatus: 'NONE' | 'AUTHORIZED' | 'UNAUTHORIZED';
  readonly overlapAuthorizationIds: readonly string[];
  readonly ambiguous: boolean;
}

export interface SessionRow {
  readonly id: string;
  readonly ownerDate: string;
  readonly start: number;
  readonly end: number | null;
  readonly status: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
  readonly breaks: readonly { readonly start: number; readonly end: number | null }[];
}

export interface ExceptionRow {
  readonly type: AttendanceDayView['exceptions'][number]['type'];
  readonly severity: 'INFO' | 'REVIEW' | 'BLOCKS_APPROVAL';
  readonly status: 'OPEN' | 'RESOLVED' | 'DISMISSED';
  readonly localDate: string;
  readonly ownerProgramId: string | null;
  /** Set by the derivation only (its owner date). */
  readonly derivationOwnerDate: string | null;
  readonly sessionId: string | null;
  /** The occurrence (column, or the derivation's `details.occurrenceId`) and its assignment. */
  readonly occurrenceId: string | null;
  readonly assignmentId: string | null;
  /** The stored interval of the exceptions that have one (`details.startAt`/`endAt`). */
  readonly start: number | null;
  readonly end: number | null;
}

export interface PresenceRow {
  readonly occurrenceId: string | null;
  readonly assignmentId: string | null;
  readonly ownerProgramId: string | null;
  readonly localDate: string;
  readonly status: 'CONFIRMED' | 'FLAGGED';
  readonly flagReason: 'OUTSIDE_WINDOW' | 'UNSCHEDULED' | null;
  readonly confirmedAt: Date;
}

/** Imam PRESENCE exception: a duty of the date covered by a TIMED session (computed on read). */
export interface PresenceCoverageRow {
  readonly occurrenceId: string;
  readonly assignmentId: string;
  readonly ownerProgramId: string | null;
  readonly localDate: string;
  readonly scheduledStart: number;
  readonly provisional: boolean;
  readonly directlyConfirmed: boolean;
  readonly sessionStart: number;
  readonly sessionEnd: number | null;
  readonly sessionStatus: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
  readonly workLocationId: string;
}

/** One assignment on one local date, as the reader may see it (computed in SQL). */
export interface PairFacts {
  /** The assignment and its engagement are not CANCELLED and in effect on the date (OD-1). */
  readonly valid: boolean;
  /** PROGRAM: historical program coverage on the date (4.1A). */
  readonly byProgram: boolean;
  /** ASSIGNED_PEOPLE: supervision in effect on the date (OD-2). */
  readonly bySupervision: boolean;
  /** The assignment's single reliable, non-reconstructed program on the date, else null. */
  readonly reliableProgram: string | null;
}

export interface DayFacts {
  readonly personId: string;
  readonly date: string;
  /** The organization's local today (completed-day rule, Q11). */
  readonly today: string;
  readonly visibility: 'FULL' | 'CLIPPED';
  /** Age-protected today (Q15). */
  readonly protectedPerson: boolean;
  readonly day: DayRow | null;
  readonly assignmentDays: readonly AssignmentDayRow[];
  readonly allocations: readonly AllocationRow[];
  readonly sessions: readonly SessionRow[];
  readonly exceptions: readonly ExceptionRow[];
  readonly presence: readonly PresenceRow[];
  /** Imam PRESENCE exception: computed by the day view's read only (absent: none shown). */
  readonly presenceCoverage?: readonly PresenceCoverageRow[];
  readonly pending: { readonly pending: boolean; readonly retrying: boolean };
  /** The stored state of each owner day the view relies on (absent: no row). */
  readonly ownerDayStates: ReadonlyMap<string, DayState>;
  /**
   * L3: every scheduled piece (any date) overlapping the view's pieces and exception intervals,
   * used only to decide whether an overlap may be disclosed to a CLIPPED reader.
   */
  readonly partnerPieces: readonly AllocationRow[];
  /** Sessions owned by an earlier date that reach into the date. */
  readonly crossingSessions: readonly { readonly ownerDate: string; readonly closed: boolean }[];
  readonly pairs: ReadonlyMap<string, PairFacts>;
  /** The reader's PROGRAM grants (attendance.read), for the frozen-program check. */
  readonly readerPrograms: readonly string[];
  readonly authorizations: ReadonlyMap<string, { readonly a: string; readonly b: string }>;
}

export const pairKey = (assignmentId: string, date: string): string => `${assignmentId}|${date}`;

/** Person-level exceptions a partial reader never sees (Q12, OD-4). */
const CLIPPED_HIDDEN: ReadonlySet<string> = new Set([
  'UNSCHEDULED_ATTENDANCE',
  'AMBIGUOUS_ALLOCATION',
  'UNSCHEDULED_PRESENCE',
  'NETWORK_UNEXPECTED',
]);

/** Person-level exceptions a partial reader may see minimally when their session is covered. */
const CLIPPED_SESSION_LINKED: ReadonlySet<string> = new Set([
  'MISSING_CLOCK_OUT',
  'BREAK_END_MISSING',
  'LONG_SESSION',
  'REQUIRED_BREAK_NOT_TAKEN',
]);

/** Exceptions that carry an interval in their stored details. */
const WITH_INTERVAL: ReadonlySet<string> = new Set([
  'UNAUTHORIZED_OVERLAP',
  'UNSCHEDULED_ATTENDANCE',
  'AMBIGUOUS_ALLOCATION',
]);

const iso = (ms: number) => new Date(ms).toISOString();
const hex = (b: Buffer | null) => (b === null ? null : b.toString('hex'));
const derived = (s: DayState | undefined) => s === 'FULL' || s === 'PROVISIONAL';

/**
 * Whether the reader covers `assignmentId` on `date`. A PROGRAM route also requires the
 * recorded program (`programId`, frozen on the piece or exception) to be the assignment's
 * reliable program on that date and one of the reader's programs (R-4.5A-3 fails closed).
 */
export function covers(
  f: Pick<DayFacts, 'pairs' | 'readerPrograms'>,
  assignmentId: string | null,
  date: string,
  programId: string | null,
): boolean {
  if (assignmentId === null) return false;
  const p = f.pairs.get(pairKey(assignmentId, date));
  if (!p || !p.valid) return false;
  if (p.bySupervision) return true;
  return (
    p.byProgram &&
    programId !== null &&
    programId === p.reliableProgram &&
    f.readerPrograms.includes(programId)
  );
}

/** A scheduled piece reliably attributed to its assignment on its date (Q11 aggregate). */
export function reliablyAttributed(f: Pick<DayFacts, 'pairs'>, a: AllocationRow): boolean {
  if (a.role === 'UNSCHEDULED' || a.assignmentId === null || a.programId === null) return false;
  const p = f.pairs.get(pairKey(a.assignmentId, a.localDate));
  return !!p && p.valid && p.reliableProgram !== null && p.reliableProgram === a.programId;
}

export function buildDayView(f: DayFacts): AttendanceDayView {
  const full = f.visibility === 'FULL';
  const state = f.day?.state;
  const isDerived = derived(state);
  const derivation: AttendanceDayView['derivation'] = {
    state: state ?? 'NONE',
    version: f.day?.version ?? null,
    derivedAt: f.day?.derivedAt ? f.day.derivedAt.toISOString() : null,
    recomputePending: f.pending.pending,
    retrying: f.pending.retrying,
    current: isDerived && !f.pending.pending,
    underivableCode: full ? (f.day?.underivableCode ?? null) : null,
    personDayHash: full && isDerived ? hex(f.day?.hash ?? null) : null,
  };

  // Covered scheduled pieces (CLIPPED) or every piece (FULL).
  const visibleAllocations = full
    ? f.allocations
    : f.allocations.filter(
        (a) => a.role !== 'UNSCHEDULED' && covers(f, a.assignmentId, a.localDate, a.programId),
      );
  const coveredSet = union(visibleAllocations.map((a) => ({ start: a.start, end: a.end })));
  const coveredOnDate = union(
    visibleAllocations
      .filter((a) => a.localDate === f.date)
      .map((a) => ({ start: a.start, end: a.end })),
  );

  const authorizationVisible = (id: string, date: string) => {
    if (full) return true;
    const pair = f.authorizations.get(id);
    return !!pair && coversAny(f, pair.a, date) && coversAny(f, pair.b, date);
  };

  return {
    personId: f.personId,
    date: f.date,
    visibility: f.visibility,
    derivation,
    physical:
      full && f.day
        ? {
            sessionCount: f.day.sessionCount,
            closedSessionCount: f.day.closedSessionCount,
            physicalMinutes: f.day.physicalMinutes,
            openSession: f.day.openSession,
            unresolvedSession: f.day.unresolvedSession,
          }
        : null,
    totals: full && isDerived && f.day ? totalsOf(f.day) : null,
    coveredSessionMs: !full && isDerived ? measure(coveredOnDate) : null,
    otherAssignmentsMs: full ? null : otherAssignments(f, coveredOnDate),
    assignments: f.assignmentDays
      .filter((d) => full || covers(f, d.assignmentId, f.date, reliableOf(f, d.assignmentId)))
      .map((d) => ({
        assignmentId: d.assignmentId,
        programId: programShown(f, full, reliableOf(f, d.assignmentId)),
        state: d.state,
        attributedMs: d.attributedMs,
        attributedScheduledMs: d.attributedScheduledMs,
        paidBreakMs: d.paidBreakMs,
        unpaidBreakMs: d.unpaidBreakMs,
        presence:
          d.presenceExpected === null || d.presenceConfirmed === null || d.presenceFlagged === null
            ? null
            : {
                expected: d.presenceExpected,
                confirmed: d.presenceConfirmed,
                flagged: d.presenceFlagged,
              },
        assignmentDayHash: derived(d.state) ? hex(d.hash) : null,
      })),
    allocations: (full
      ? visibleAllocations.map((a) => ({ a, status: a.overlapStatus }))
      : clippedPieces(f, visibleAllocations)
    ).map(({ a, status }) => ({
      ownerDate: a.ownerDate,
      localDate: a.localDate,
      startAt: iso(a.start),
      endAt: iso(a.end),
      role: a.role,
      assignmentId: a.assignmentId,
      occurrenceId: a.occurrenceId,
      netMs: a.netMs,
      paidBreakMs: a.paidBreakMs,
      unpaidBreakMs: a.unpaidBreakMs,
      unclassifiedBreakMs: a.unclassifiedBreakMs,
      overlapStatus: status,
      overlapAuthorizationIds: a.overlapAuthorizationIds.filter((id) =>
        authorizationVisible(id, a.localDate),
      ),
      // Phase 4.6C (review M1): on a DECIDED piece, `ambiguous` says another assignment could
      // have received the time, usually in another program: FULL readers only.
      ambiguous: full ? a.ambiguous : false,
    })),
    sessions: full
      ? f.sessions.filter((s) => s.ownerDate === f.date).map(fullSession)
      : clippedSessions(f.sessions, coveredSet),
    presence: f.presence
      .filter(
        (p) =>
          full ||
          (p.occurrenceId !== null && covers(f, p.assignmentId, p.localDate, p.ownerProgramId)),
      )
      .map((p) => ({
        occurrenceId: p.occurrenceId,
        status: p.status,
        flagReason: p.flagReason,
        confirmedAt: p.confirmedAt.toISOString(),
      })),
    // Same visibility as `presence`: CLIPPED readers see only the duties of assignments they
    // cover, and never the covering session (the Person's other work).
    presenceCoverage: (f.presenceCoverage ?? [])
      .filter((c) => full || covers(f, c.assignmentId, c.localDate, c.ownerProgramId))
      .map((c) => ({
        occurrenceId: c.occurrenceId,
        scheduledStartAt: iso(c.scheduledStart),
        provisional: c.provisional,
        directlyConfirmed: c.directlyConfirmed,
        session: full
          ? {
              startAt: iso(c.sessionStart),
              endAt: c.sessionEnd === null ? null : iso(c.sessionEnd),
              status: c.sessionStatus,
              workLocationId: c.workLocationId,
            }
          : null,
      })),
    exceptions: exceptionsOf(f, coveredSet),
  };
}

/**
 * L3 (Owner decision 2026-11-29): in CLIPPED, a program identifier is shown only when it is one
 * of the reader's PROGRAM grants; a supervision-only reader never learns one.
 */
function programShown(f: DayFacts, full: boolean, programId: string | null): string | null {
  if (full || programId === null) return programId;
  return f.readerPrograms.includes(programId) ? programId : null;
}

/**
 * L3: a covered piece's overlap status is disclosed in CLIPPED only when every other scheduled
 * piece it overlaps (any assignment, any program) is itself covered, and every authorization it
 * cites has both sides covered. Otherwise the status would reveal an uncovered assignment, so it
 * is withheld (`null`), never replaced by an affirmative value.
 */
function overlapDisclosed(f: DayFacts, a: AllocationRow): boolean {
  if (a.overlapStatus === 'NONE') return true;
  if (
    !partnersCovered(
      f,
      a.start,
      a.end,
      (b) => b.assignmentId !== a.assignmentId || b.occurrenceId !== a.occurrenceId,
    )
  )
    return false;
  return a.overlapAuthorizationIds.every((id) => {
    const pair = f.authorizations.get(id);
    return !!pair && coversAny(f, pair.a, a.localDate) && coversAny(f, pair.b, a.localDate);
  });
}

/**
 * L3: whether every other scheduled piece overlapping `[start, end)` (selected by `other`) is
 * covered for the reader. No such piece means an unknown partner: not covered (fail closed).
 */
function partnersCovered(
  f: DayFacts,
  start: number,
  end: number,
  other: (b: AllocationRow) => boolean,
): boolean {
  const partners = f.partnerPieces.filter(
    (b) => b.role !== 'UNSCHEDULED' && b.start < end && start < b.end && other(b),
  );
  return (
    partners.length > 0 &&
    partners.every((b) => covers(f, b.assignmentId, b.localDate, b.programId))
  );
}

/**
 * L3: the CLIPPED pieces with their disclosed overlap status. The derivation splits a duty's
 * piece where another assignment's duty begins or ends, so the boundaries themselves would
 * reveal an uncovered assignment's times: contiguous pieces of the same occurrence, role and
 * session are merged whenever either one's status is withheld (durations summed, status `null`).
 */
function clippedPieces(
  f: DayFacts,
  rows: readonly AllocationRow[],
): { a: AllocationRow; status: AllocationRow['overlapStatus'] | null }[] {
  const out: { a: AllocationRow; status: AllocationRow['overlapStatus'] | null }[] = [];
  const last = new Map<string, number>();
  for (const a of [...rows].sort((x, y) => x.start - y.start || x.end - y.end)) {
    const status = overlapDisclosed(f, a) ? a.overlapStatus : null;
    const key = [
      a.assignmentId,
      a.occurrenceId,
      a.role,
      a.sessionId,
      a.ownerDate,
      a.localDate,
    ].join('|');
    const i = last.get(key);
    const p = i === undefined ? undefined : out[i];
    if (p && p.a.end === a.start && (p.status === null || status === null)) {
      out[i!] = {
        a: {
          ...p.a,
          end: a.end,
          netMs: p.a.netMs + a.netMs,
          paidBreakMs: p.a.paidBreakMs + a.paidBreakMs,
          unpaidBreakMs: p.a.unpaidBreakMs + a.unpaidBreakMs,
          unclassifiedBreakMs: p.a.unclassifiedBreakMs + a.unclassifiedBreakMs,
          overlapAuthorizationIds: [
            ...new Set([...p.a.overlapAuthorizationIds, ...a.overlapAuthorizationIds]),
          ],
          ambiguous: p.a.ambiguous || a.ambiguous,
        },
        status: null,
      };
      continue;
    }
    last.set(key, out.length);
    out.push({ a, status });
  }
  return out;
}

/** Covered on the date by any route (an authorization's sides carry no frozen program). */
function coversAny(f: DayFacts, assignmentId: string, date: string): boolean {
  return covers(
    f,
    assignmentId,
    date,
    f.pairs.get(pairKey(assignmentId, date))?.reliableProgram ?? null,
  );
}

function reliableOf(f: DayFacts, assignmentId: string): string | null {
  return f.pairs.get(pairKey(assignmentId, f.date))?.reliableProgram ?? null;
}

function totalsOf(d: DayRow): AttendanceDayView['totals'] {
  const values = [
    d.physicalMs,
    d.netUniqueMs,
    d.uniqueScheduledMs,
    d.unscheduledMs,
    d.ambiguousMs,
    d.breakPaidMs,
    d.breakUnpaidMs,
    d.breakMixedMs,
    d.breakUnclassifiedMs,
    d.presenceExpected,
    d.presenceConfirmed,
    d.presenceFlagged,
  ];
  // A FULL or PROVISIONAL row has every value (database CHECK); never invent one.
  if (values.some((v) => v === null)) return null;
  return {
    physicalMs: d.physicalMs!,
    netUniqueMs: d.netUniqueMs!,
    uniqueScheduledMs: d.uniqueScheduledMs!,
    unscheduledMs: d.unscheduledMs!,
    ambiguousMs: d.ambiguousMs!,
    breaks: {
      paidMs: d.breakPaidMs!,
      unpaidMs: d.breakUnpaidMs!,
      mixedMs: d.breakMixedMs!,
      unclassifiedMs: d.breakUnclassifiedMs!,
    },
    presence: {
      expected: d.presenceExpected!,
      confirmed: d.presenceConfirmed!,
      flagged: d.presenceFlagged!,
    },
  };
}

/**
 * Q11 aggregate: the measure of the non-covered scheduled pieces of the date outside the covered
 * ones. Only on a completed day (FULL, nothing pending, before the organization's today), never
 * for an age-protected Person, and only when every non-covered scheduled piece of the date is
 * reliably attributed (no transfer-day, unknown, reconstructed, cancelled or mismatched
 * attribution); otherwise `null`, never a partial figure. Unscheduled and ambiguous time is never
 * included.
 */
function otherAssignments(f: DayFacts, covered: readonly Interval[]): number | null {
  if (f.day?.state !== 'FULL' || f.pending.pending || !(f.date < f.today)) return null;
  if (f.protectedPerson) return null;
  // Pieces counting for the date may come from an earlier owner day: that day must be complete
  // too (a closed session and a FULL derivation), or the figure could be partial.
  if (f.crossingSessions.some((c) => !c.closed || f.ownerDayStates.get(c.ownerDate) !== 'FULL'))
    return null;
  if (
    f.allocations.some(
      (a) => a.localDate === f.date && f.ownerDayStates.get(a.ownerDate) !== 'FULL',
    )
  )
    return null;
  const others = f.allocations.filter(
    (a) =>
      a.localDate === f.date &&
      a.role !== 'UNSCHEDULED' &&
      !covers(f, a.assignmentId, a.localDate, a.programId),
  );
  if (others.some((a) => !reliablyAttributed(f, a))) return null;
  return measure(subtract(union(others.map((a) => ({ start: a.start, end: a.end }))), covered));
}

function fullSession(s: SessionRow): AttendanceDayView['sessions'][number] {
  return {
    ownerDate: s.ownerDate,
    startAt: iso(s.start),
    endAt: s.end === null ? null : iso(s.end),
    status: s.status,
    breaks: s.breaks.map((b) => ({
      startAt: iso(b.start),
      endAt: b.end === null ? null : iso(b.end),
    })),
  };
}

/**
 * CLIPPED: each CLOSED session intersected with the covered pieces (one entry per covered
 * piece); breaks clipped to the piece. Open and unresolved sessions are never shown (no live
 * state, P4-D17 condition).
 */
function clippedSessions(
  sessions: readonly SessionRow[],
  covered: readonly Interval[],
): AttendanceDayView['sessions'] {
  const out: AttendanceDayView['sessions'] = [];
  for (const s of sessions) {
    if (s.status !== 'CLOSED' || s.end === null) continue;
    for (const piece of intersect([{ start: s.start, end: s.end }], covered)) {
      const breaks = s.breaks.flatMap((b) =>
        intersect([{ start: b.start, end: b.end ?? s.end! }], [piece]).map((x) => ({
          startAt: iso(x.start),
          endAt: iso(x.end),
        })),
      );
      out.push({
        ownerDate: s.ownerDate,
        startAt: iso(piece.start),
        endAt: iso(piece.end),
        status: 'CLOSED',
        breaks,
      });
    }
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

function exceptionsOf(f: DayFacts, covered: readonly Interval[]): AttendanceDayView['exceptions'] {
  const full = f.visibility === 'FULL';
  const sessionOf = new Map(f.sessions.map((s) => [s.id, s]));
  const out: AttendanceDayView['exceptions'] = [];
  for (const e of f.exceptions) {
    // OD-7 (R-B2-1): exceptions raised by an earlier derivation of their owner day are stale
    // when that owner day (this date, or another one) is no longer FULL or PROVISIONAL.
    if (e.derivationOwnerDate !== null && !derived(f.ownerDayStates.get(e.derivationOwnerDate)))
      continue;
    if (full) {
      out.push({
        type: e.type,
        severity: e.severity,
        status: e.status,
        startAt: WITH_INTERVAL.has(e.type) && e.start !== null ? iso(e.start) : null,
        endAt: WITH_INTERVAL.has(e.type) && e.end !== null ? iso(e.end) : null,
        occurrenceId: e.occurrenceId,
      });
      continue;
    }
    if (e.ownerProgramId !== null) {
      // Assignment-owned: only when the reader covers its assignment (and program) on its date.
      if (!covers(f, e.assignmentId, e.localDate, e.ownerProgramId)) continue;
      let startAt: string | null = null;
      let endAt: string | null = null;
      // L3 (supersedes Q12 here): an overlap exception is shown only when every assignment it
      // overlaps is covered for the reader; otherwise it would reveal an uncovered assignment.
      if (
        e.type === 'UNAUTHORIZED_OVERLAP' &&
        (e.start === null ||
          e.end === null ||
          !partnersCovered(f, e.start, e.end, (b) => b.assignmentId !== e.assignmentId))
      )
        continue;
      if (e.type === 'UNAUTHORIZED_OVERLAP' && e.start !== null && e.end !== null) {
        // Only the exception's own covered pieces, and only when one contiguous fragment
        // remains (a span across fragments would include uncovered time).
        const own = union(
          f.allocations
            .filter(
              (a) =>
                a.assignmentId === e.assignmentId &&
                a.localDate === e.localDate &&
                a.role !== 'UNSCHEDULED' &&
                covers(f, a.assignmentId, a.localDate, a.programId),
            )
            .map((a) => ({ start: a.start, end: a.end })),
        );
        const inside = intersect([{ start: e.start, end: e.end }], intersect(own, covered));
        if (inside.length === 1) {
          startAt = iso(inside[0]!.start);
          endAt = iso(inside[0]!.end);
        }
      }
      // The overlap count of the other side is never part of the representation (Q12).
      out.push({
        type: e.type,
        severity: e.severity,
        status: e.status,
        startAt,
        endAt,
        occurrenceId: e.occurrenceId,
      });
      continue;
    }
    // Person-level (OD-4): hidden, or a minimal representation when its session is covered.
    if (CLIPPED_HIDDEN.has(e.type) || !CLIPPED_SESSION_LINKED.has(e.type)) continue;
    const s = e.sessionId === null ? undefined : sessionOf.get(e.sessionId);
    if (!s) continue;
    const span = { start: s.start, end: s.end ?? s.start };
    if (measure(intersect([span], covered)) === 0) continue;
    out.push({
      type: e.type,
      severity: e.severity,
      status: e.status,
      startAt: null,
      endAt: null,
      occurrenceId: null,
    });
  }
  return out;
}
