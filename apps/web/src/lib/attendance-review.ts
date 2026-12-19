import type {
  ATTENDANCE_CORRECTION_KINDS,
  ATTENDANCE_CORRECTION_STATUSES,
  ATTENDANCE_EVENT_SOURCES,
  ATTENDANCE_EVENT_TYPES,
  ATTENDANCE_EXCEPTION_ALL_STATUSES,
  ATTENDANCE_EXCEPTION_BULK_OUTCOMES,
  ATTENDANCE_EXCEPTION_VISIBILITIES,
  AttendanceCorrectionRequest,
  AttendanceDayView,
  AttendanceEventItem,
  ManualAttendanceEventType,
} from '@iok/contracts';
import { isCalendarDateParam, localInstant, REASON_MAX, REASON_MIN } from '@/lib/attendance';
import type { ApiError } from '@/lib/api-client';
import { formatTime } from '@/lib/format';
import { addDays } from '@/lib/scheduling';

/**
 * Phase 4.8 F2: pure helpers for the attendance review and evidence screens. Nothing here decides
 * access, eligibility or attendance: the API authorizes every read and change, decides what each
 * reader sees (FULL, SCOPED or MINIMAL) and refuses what it does not allow. These helpers only
 * label what the API returned, shape request bodies for the API to validate, and say when a
 * refusal means the screen is out of date. They never retry a refused change.
 */

/**
 * Evidence routes without a shared constant in the contracts package (the paths are the API's,
 * `attendance-manual` and `attendance-correction` controllers).
 */
export const ATTENDANCE_EVIDENCE_ROUTES = {
  manual: '/attendance/events',
  correct: (eventId: string) => `/attendance/events/${eventId}/correct`,
  void: (eventId: string) => `/attendance/events/${eventId}/void`,
  personEvents: (personId: string) => `/attendance/people/${personId}/events`,
} as const;

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

// ---------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------

export const EXCEPTION_REVIEW_STATUS: Record<
  (typeof ATTENDANCE_EXCEPTION_ALL_STATUSES)[number],
  { label: string; tone: Tone }
> = {
  OPEN: { label: 'Open', tone: 'warning' },
  RESOLVED: { label: 'Resolved', tone: 'success' },
  DISMISSED: { label: 'Dismissed', tone: 'neutral' },
  SUPERSEDED: { label: 'Replaced by newer records', tone: 'neutral' },
};

export const EXCEPTION_VISIBILITY: Record<
  (typeof ATTENDANCE_EXCEPTION_VISIBILITIES)[number],
  string | null
> = {
  FULL: null,
  SCOPED: 'Details limited to your access',
  MINIMAL: 'Summary only: this concerns the person’s whole day',
};

export const BULK_OUTCOME: Record<
  (typeof ATTENDANCE_EXCEPTION_BULK_OUTCOMES)[number],
  { label: string; tone: Tone }
> = {
  DISMISSED: { label: 'Dismissed', tone: 'success' },
  NOT_FOUND: { label: 'Not available', tone: 'neutral' },
  FORBIDDEN: { label: 'Not permitted', tone: 'danger' },
  SELF_ENTRY: { label: 'Your own attendance: not permitted', tone: 'danger' },
  CONFLICT: { label: 'Changed since loaded', tone: 'warning' },
  EXCEPTION_STATE: { label: 'No longer open', tone: 'warning' },
};

export const CORRECTION_KIND: Record<(typeof ATTENDANCE_CORRECTION_KINDS)[number], string> = {
  MISSING_PUNCH: 'Missing punch',
  WRONG_TIME: 'Wrong time',
  WRONG_ASSIGNMENT: 'Wrong assignment',
  OTHER: 'Something else',
};

export const CORRECTION_STATUS: Record<
  (typeof ATTENDANCE_CORRECTION_STATUSES)[number],
  { label: string; tone: Tone }
> = {
  SUBMITTED: { label: 'Waiting for review', tone: 'warning' },
  ACCEPTED: { label: 'Accepted', tone: 'success' },
  REJECTED: { label: 'Rejected', tone: 'neutral' },
  WITHDRAWN: { label: 'Withdrawn', tone: 'neutral' },
};

export const EVENT_TYPE: Record<(typeof ATTENDANCE_EVENT_TYPES)[number], string> = {
  CLOCK_IN: 'Clock in',
  CLOCK_OUT: 'Clock out',
  BREAK_START: 'Break start',
  BREAK_END: 'Break end',
  PRESENCE_CONFIRM: 'Presence confirmation',
  CORRECTION: 'Time corrected',
  VOID: 'Voided',
  SESSION_ABANDONED: 'Session closed by the system',
  SESSION_UNRESOLVED: 'Session marked unresolved',
};

export const EVENT_SOURCE: Record<(typeof ATTENDANCE_EVENT_SOURCES)[number], string> = {
  KIOSK: 'Kiosk',
  MANUAL: 'Entered by staff',
  SYSTEM: 'System',
  VOLUNTEER_MANUAL: 'Volunteer record',
};

/** Who made a review decision, without naming anyone (no user directory lookup). */
export function actorLabel(actorUserId: string | null, me: string): string | null {
  if (actorUserId === null) return null;
  return actorUserId === me ? 'You' : 'Another reviewer';
}

// ---------------------------------------------------------------------------------------------
// Ranges and reasons
// ---------------------------------------------------------------------------------------------

export interface DateRange {
  readonly from: string;
  readonly to: string;
}

/** The default review window: the last 7 days, today included. */
export function recentRange(today: string, days = 7): DateRange {
  return { from: addDays(today, -(days - 1)), to: today };
}

/** A message when a range is not a valid window of at most `maxDays` days; otherwise null. */
export function rangeProblem(from: string, to: string, maxDays: number): string | null {
  if (!isCalendarDateParam(from) || !isCalendarDateParam(to)) return 'Enter both dates.';
  if (from > to) return 'The start date must not be after the end date.';
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days >= maxDays) return `Choose at most ${maxDays} days.`;
  return null;
}

/** A reviewer's reason, checked for a helpful message (the API validates again). */
export function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length < REASON_MIN) return `Give a reason of at least ${REASON_MIN} characters.`;
  if (trimmed.length > REASON_MAX) return `Use at most ${REASON_MAX} characters.`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Refusals that mean "out of date": shown with a refresh, never retried
// ---------------------------------------------------------------------------------------------

/**
 * Codes after which the screen must be reloaded before anything else is tried: the record, the
 * evidence chain or the derivation changed since it was loaded, or a recalculation is pending.
 * The change is never sent again automatically.
 */
export const STALE_CODES: ReadonlySet<string> = new Set([
  'CONFLICT',
  'EXCEPTION_STATE',
  'CORRECTION_REQUEST_STATE',
  'CORRECTION_REQUEST_STALE',
  'ALREADY_SUPERSEDED',
  'ATTENDANCE_CHANGED',
  'ATTENDANCE_RECOMPUTE_PENDING',
  'EVENT_VOIDED',
  'APPROVAL_STATE',
]);

export function isStale(error: ApiError | null): boolean {
  return error !== null && STALE_CODES.has(error.code);
}

// ---------------------------------------------------------------------------------------------
// Correction requests (reviewer)
// ---------------------------------------------------------------------------------------------

export type Acceptability =
  { readonly acceptable: true } | { readonly acceptable: false; readonly why: string };

/**
 * Whether the web offers "Accept" (the API decides: this only avoids offering an action that the
 * contract says can never succeed). `WRONG_ASSIGNMENT` and `OTHER` are never accepted (C5, D5);
 * a missing break start is not accepted (B-5). These are rejected with a reason instead.
 */
export function acceptability(request: AttendanceCorrectionRequest): Acceptability {
  if (request.status !== 'SUBMITTED') return { acceptable: false, why: 'Already decided.' };
  if (request.kind === 'WRONG_TIME') return { acceptable: true };
  if (request.kind === 'MISSING_PUNCH') {
    const type = 'type' in request.proposed ? request.proposed.type : null;
    if (type === 'BREAK_START') {
      return {
        acceptable: false,
        why: 'A missing break start cannot be added from a request. Reject it with a reason, or record the break by manual entry if appropriate.',
      };
    }
    return { acceptable: true };
  }
  return {
    acceptable: false,
    why:
      request.kind === 'WRONG_ASSIGNMENT'
        ? 'Requests to move time to another assignment cannot be accepted. Reject it with a reason; an organization administrator can record an allocation decision instead.'
        : 'Requests of this kind cannot be accepted automatically. Reject it with a reason after following up.',
  };
}

/** A one-line description of what the person proposed. */
export function proposalSummary(request: AttendanceCorrectionRequest): string {
  const p = request.proposed;
  if (request.kind === 'MISSING_PUNCH' && 'type' in p && 'occurredAt' in p) {
    return `${EVENT_TYPE[p.type]} at ${formatTime(p.occurredAt)}`;
  }
  if (request.kind === 'WRONG_TIME' && 'correctedOccurredAt' in p) {
    return `A recorded punch should be ${formatTime(p.correctedOccurredAt)}`;
  }
  if (request.kind === 'WRONG_ASSIGNMENT') return 'Time belongs to another assignment';
  return 'Described in the details';
}

// ---------------------------------------------------------------------------------------------
// Evidence (events, corrections and voids)
// ---------------------------------------------------------------------------------------------

const ROOT_TYPES: ReadonlySet<string> = new Set([
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
  'PRESENCE_CONFIRM',
  'SESSION_ABANDONED',
  'SESSION_UNRESOLVED',
]);
const CORRECTABLE: ReadonlySet<string> = new Set([
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
]);

export interface EvidenceChain {
  readonly root: AttendanceEventItem;
  /** CORRECTION and VOID events on this root, oldest first. */
  readonly changes: readonly AttendanceEventItem[];
  /** The chain head the API reports (the event a correction or void must name). */
  readonly headEventId: string;
  readonly voided: boolean;
  /** The time in force, or null when voided (or not reported). */
  readonly effectiveAt: string | null;
  /** Clock and break chains that are not voided: correct and void are offered. */
  readonly changeable: boolean;
  /** The head is a correction, so "undo the last correction" is offered. */
  readonly hasCorrection: boolean;
}

/**
 * Groups the API's event list into one chain per root, in the order returned (roots are followed
 * by their chains). A change whose root is not in the list (outside the range) is not shown on
 * its own: the API returns roots with their chains.
 */
export function evidenceChains(items: readonly AttendanceEventItem[]): EvidenceChain[] {
  const byRoot = new Map<string, AttendanceEventItem[]>();
  const roots: AttendanceEventItem[] = [];
  for (const item of items) {
    if (item.id === item.rootEventId && ROOT_TYPES.has(item.type)) roots.push(item);
    else {
      const list = byRoot.get(item.rootEventId) ?? [];
      list.push(item);
      byRoot.set(item.rootEventId, list);
    }
  }
  return roots.map((root) => {
    const changes = [...(byRoot.get(root.id) ?? [])].sort((a, b) =>
      a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0,
    );
    const headEventId = root.effective?.headEventId ?? changes.at(-1)?.id ?? root.id;
    const voided = root.effective?.voided ?? false;
    const head = changes.find((c) => c.id === headEventId);
    return {
      root,
      changes,
      headEventId,
      voided,
      effectiveAt: voided ? null : (root.effective?.effectiveOccurredAt ?? root.occurredAt),
      changeable: CORRECTABLE.has(root.type) && !voided,
      hasCorrection: head?.type === 'CORRECTION',
    };
  });
}

export type TimeEntry =
  { readonly ok: true; readonly iso: string } | { readonly ok: false; readonly error: string };

/** A Toronto wall-clock date and time as an instant with an explicit offset (never guessed). */
export function torontoInstant(date: string, time: string): TimeEntry {
  if (!isCalendarDateParam(date)) return { ok: false, error: 'Enter a date.' };
  if (!time) return { ok: false, error: 'Enter a time.' };
  const instant = localInstant(date, time);
  if (instant.ok) return { ok: true, iso: instant.iso };
  if (instant.reason === 'NONEXISTENT') {
    return { ok: false, error: 'This time does not exist on this date (clock change).' };
  }
  if (instant.reason === 'AMBIGUOUS') {
    return {
      ok: false,
      error:
        'This time happens twice on this date (clock change). It cannot be entered here; contact an organization administrator.',
    };
  }
  return { ok: false, error: 'Enter a time as hours and minutes.' };
}

export interface ManualEventInput {
  readonly type: ManualAttendanceEventType | '';
  readonly date: string;
  readonly time: string;
  readonly reason: string;
}

export type Built<T> =
  | { readonly ok: true; readonly body: T }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

export function buildManualEvent(
  personId: string,
  input: ManualEventInput,
): Built<{
  personId: string;
  type: ManualAttendanceEventType;
  occurredAt: string;
  reason: string;
}> {
  const errors: Record<string, string> = {};
  if (!input.type) errors.type = 'Choose what to record.';
  const when = torontoInstant(input.date, input.time);
  if (!when.ok) errors[input.date ? 'time' : 'date'] = when.error;
  const reason = reasonProblem(input.reason);
  if (reason) errors.reason = reason;
  if (Object.keys(errors).length > 0 || !when.ok || !input.type) return { ok: false, errors };
  return {
    ok: true,
    body: { personId, type: input.type, occurredAt: when.iso, reason: input.reason.trim() },
  };
}

export function buildEventCorrection(input: {
  readonly date: string;
  readonly time: string;
  readonly reason: string;
}): Built<{ correctedOccurredAt: string; reason: string }> {
  const errors: Record<string, string> = {};
  const when = torontoInstant(input.date, input.time);
  if (!when.ok) errors[input.date ? 'time' : 'date'] = when.error;
  const reason = reasonProblem(input.reason);
  if (reason) errors.reason = reason;
  if (Object.keys(errors).length > 0 || !when.ok) return { ok: false, errors };
  return { ok: true, body: { correctedOccurredAt: when.iso, reason: input.reason.trim() } };
}

/** The organization-local date and wall time of an instant (for prefilling a correction). */
export function torontoParts(iso: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Allocation decisions (ORGANIZATION only)
// ---------------------------------------------------------------------------------------------

export interface AllocationCandidate {
  readonly key: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly reason: 'UNSCHEDULED' | 'AMBIGUOUS';
}

/**
 * The pieces of the owner date's sessions that a decision may allocate: unscheduled or ambiguous
 * time not already DECIDED, exactly as the FULL day view lists them (the API decides eligibility). Adjacent pieces
 * are not merged: each is offered as the API stored it.
 */
export function allocationCandidates(
  view: AttendanceDayView,
  ownerDate: string,
): AllocationCandidate[] {
  if (view.visibility !== 'FULL') return [];
  const out = new Map<string, AllocationCandidate>();
  for (const a of view.allocations) {
    if (a.ownerDate !== ownerDate) continue;
    // Already decided: changed or revoked from the decision itself, never decided twice.
    if (a.role === 'DECIDED') continue;
    if (a.role !== 'UNSCHEDULED' && !a.ambiguous) continue;
    const key = `${a.startAt}|${a.endAt}`;
    if (!out.has(key)) {
      out.set(key, {
        key,
        startAt: a.startAt,
        endAt: a.endAt,
        reason: a.ambiguous ? 'AMBIGUOUS' : 'UNSCHEDULED',
      });
    }
  }
  return [...out.values()].sort((x, y) => (x.startAt < y.startAt ? -1 : 1));
}

/**
 * Why a decision cannot be recorded against this day view now (null: it can be sent; the API
 * still checks the version, hash, session and assignment rules).
 */
export function allocationBlocker(view: AttendanceDayView): string | null {
  if (view.visibility !== 'FULL') return 'Allocation decisions need organization-wide access.';
  if (view.derivation.recomputePending) {
    return 'This day is being recalculated. Refresh in a moment before recording a decision.';
  }
  if (
    view.derivation.version === null ||
    view.derivation.personDayHash === null ||
    (view.derivation.state !== 'FULL' && view.derivation.state !== 'PROVISIONAL')
  ) {
    return 'This day has not been calculated, so no decision can be recorded yet.';
  }
  return null;
}
