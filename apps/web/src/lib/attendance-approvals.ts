import type {
  ATTENDANCE_DAY_STATES,
  ATTENDANCE_APPROVAL_ACTIONS,
  ATTENDANCE_APPROVAL_CAUSES,
  ATTENDANCE_APPROVAL_STATUSES,
  AttendanceApprovalListItem,
  AttendanceApprovalOutcome,
  AttendanceApprovalResultItem,
} from '@iok/contracts';

/**
 * Phase 4.8 F3: pure helpers for the attendance approval screens. Nothing here decides access or
 * eligibility: the API authorizes every read and decision, checks scope, age protection,
 * self-approval, separation of duties, blocking exceptions and the derivation hash, and reports
 * one outcome per item. These helpers only label what the API returned and shape request bodies
 * from the fields it returned. A refused or uncertain decision is never sent again
 * automatically.
 */

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export const APPROVAL_STATUS: Record<
  (typeof ATTENDANCE_APPROVAL_STATUSES)[number],
  { label: string; tone: Tone }
> = {
  PENDING: { label: 'Awaiting decision', tone: 'warning' },
  APPROVED: { label: 'Approved', tone: 'success' },
  REJECTED: { label: 'Rejected', tone: 'danger' },
};

export const APPROVAL_LAST_ACTION: Record<(typeof ATTENDANCE_APPROVAL_ACTIONS)[number], string> = {
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  INVALIDATED: 'Returned to awaiting decision automatically',
  REOPENED: 'Reopened',
};

export const APPROVAL_CAUSE: Record<(typeof ATTENDANCE_APPROVAL_CAUSES)[number], string> = {
  DERIVATION_CHANGED: 'the attendance for this day changed after the decision',
  BLOCKING_EXCEPTION: 'an exception that must be resolved before approval was opened',
};

/** How complete the day's calculation is (a derivation state, never an approval). */
export const DERIVATION_STATE: Record<
  (typeof ATTENDANCE_DAY_STATES)[number],
  { label: string; tone: Tone }
> = {
  NONE: { label: 'No calculation yet', tone: 'neutral' },
  PHYSICAL_ONLY: { label: 'Clocked time only', tone: 'neutral' },
  PROVISIONAL: { label: 'Provisional', tone: 'info' },
  FULL: { label: 'Calculated', tone: 'success' },
  UNDERIVABLE: { label: 'Could not be calculated', tone: 'warning' },
};

/**
 * Settlement, shown separately from the stored decision (Owner decision 5, PR #60). Only the
 * API's `settled` flag says a day may be consumed downstream; an approval alone never does, and
 * nothing here ever calls a day payroll-ready.
 */
export interface Settlement {
  readonly label: string;
  readonly tone: Tone;
  readonly detail: string | null;
}

export function settlement(item: AttendanceApprovalListItem): Settlement {
  if (item.settled) {
    return {
      label: 'Settled',
      tone: 'success',
      detail: 'Approved against the current calculation, with nothing pending.',
    };
  }
  if (item.approvalStatus === 'APPROVED') {
    return {
      label: 'Not settled',
      tone: 'warning',
      detail: item.recomputePending
        ? 'Approved, but a recalculation is pending. The approval may be returned for a new decision.'
        : 'Approved, but not settled: the calculation or its exceptions changed since. Refresh to see the latest state.',
    };
  }
  return { label: 'Not settled', tone: 'neutral', detail: null };
}

/** The assignment-day key the API reports results by. */
export function itemKey(i: { personId: string; date: string; assignmentId: string }): string {
  return `${i.personId.toLowerCase()}|${i.date}|${i.assignmentId.toLowerCase()}`;
}

/**
 * Why a listed day cannot be sent for a decision now, from the API's own fields; `null` when it
 * can be sent. The API still decides (blocking exceptions, self-approval, separation of duties
 * and scope are checked there only).
 */
export function decisionBlocker(item: AttendanceApprovalListItem): string | null {
  if (item.approvalStatus !== 'PENDING') {
    return 'A decision is recorded. It must be reopened before a new decision.';
  }
  if (item.recomputePending) {
    return 'A recalculation is pending. Refresh later, then decide against the new figures.';
  }
  if (item.derivationState !== 'FULL' || item.derivationHash === null) {
    return 'This day is not completely calculated yet, so it cannot be decided.';
  }
  return null;
}

/** One request item, bound to the hash the reviewer saw. */
export function decisionItem(item: AttendanceApprovalListItem): {
  personId: string;
  date: string;
  assignmentId: string;
  derivationHash: string;
} | null {
  if (decisionBlocker(item) !== null || item.derivationHash === null) return null;
  return {
    personId: item.personId,
    date: item.date,
    assignmentId: item.assignmentId,
    derivationHash: item.derivationHash,
  };
}

export interface OutcomeText {
  readonly label: string;
  readonly tone: Tone;
  readonly detail: string;
  /** The reviewer should refresh before anything else (nothing was changed). */
  readonly refresh: boolean;
}

export const APPROVAL_OUTCOME: Record<AttendanceApprovalOutcome, OutcomeText> = {
  APPROVED: { label: 'Approved', tone: 'success', detail: 'Approved.', refresh: false },
  REJECTED: { label: 'Rejected', tone: 'success', detail: 'Rejected.', refresh: false },
  ALREADY_APPROVED: {
    label: 'Already approved',
    tone: 'info',
    detail: 'This day was already approved against the same figures. Nothing changed.',
    refresh: false,
  },
  ALREADY_REJECTED: {
    label: 'Already rejected',
    tone: 'info',
    detail: 'This day was already rejected against the same figures. Nothing changed.',
    refresh: false,
  },
  NOT_FOUND: {
    label: 'Not available',
    tone: 'warning',
    detail: 'This day does not exist, or it is not visible with your access. Nothing changed.',
    refresh: true,
  },
  SELF_APPROVAL: {
    label: 'Your own attendance',
    tone: 'danger',
    detail:
      'You cannot decide your own attendance, or attendance that cannot be shown not to be yours. Nothing changed. Another reviewer must decide it.',
    refresh: false,
  },
  SEPARATION_OF_DUTIES: {
    label: 'You recorded evidence for this day',
    tone: 'danger',
    detail:
      'You entered, corrected or voided attendance evidence in this calculation, so another reviewer must decide it. Nothing changed.',
    refresh: false,
  },
  ATTENDANCE_CHANGED: {
    label: 'Changed since you loaded it',
    tone: 'warning',
    detail:
      'The attendance for this day changed after you loaded it. Nothing changed. The list has been refreshed: review the day again before deciding.',
    refresh: true,
  },
  BLOCKING_EXCEPTIONS: {
    label: 'Exceptions must be resolved first',
    tone: 'warning',
    detail: 'Open exceptions must be resolved before this day can be approved. Nothing changed.',
    refresh: false,
  },
  ATTENDANCE_RECOMPUTE_PENDING: {
    label: 'Recalculation pending',
    tone: 'warning',
    detail:
      'A recalculation is pending for this day, so the decision is not settled. Nothing new was recorded. Refresh later and decide against the new figures.',
    refresh: true,
  },
  ATTENDANCE_NOT_APPROVABLE: {
    label: 'Not completely calculated',
    tone: 'warning',
    detail: 'This day is not completely calculated, so it cannot be decided yet. Nothing changed.',
    refresh: true,
  },
  APPROVAL_STATE: {
    label: 'Another decision is recorded',
    tone: 'warning',
    detail:
      'The other decision is already recorded for this day. Nothing changed. It must be reopened first.',
    refresh: true,
  },
};

/** Outcomes counted as "done" in a batch summary. */
const DONE: ReadonlySet<AttendanceApprovalOutcome> = new Set(['APPROVED', 'REJECTED']);

export interface ResultSummary {
  readonly done: number;
  readonly others: readonly { outcome: AttendanceApprovalOutcome; count: number }[];
}

export function summarizeResults(results: readonly AttendanceApprovalResultItem[]): ResultSummary {
  const counts = new Map<AttendanceApprovalOutcome, number>();
  for (const r of results) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  let done = 0;
  const others: { outcome: AttendanceApprovalOutcome; count: number }[] = [];
  for (const [outcome, count] of counts) {
    if (DONE.has(outcome)) done += count;
    else others.push({ outcome, count });
  }
  return { done, others };
}

/**
 * Whether to offer the ORGANIZATION separation override after a refusal (P4-D28). Only for
 * `SEPARATION_OF_DUTIES`, only to an ORGANIZATION approver, and never for self-approval, which
 * no override permits. The API checks all of this again.
 */
export function overrideOffered(
  outcome: AttendanceApprovalOutcome | undefined,
  orgApprover: boolean,
): boolean {
  return orgApprover && outcome === 'SEPARATION_OF_DUTIES';
}
