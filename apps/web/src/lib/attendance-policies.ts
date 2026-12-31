import {
  ATTENDANCE_EXCEPTION_TYPES,
  ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS,
  ATTENDANCE_RECALCULATION_MAX_DAYS_BACK,
  type AttendanceBindingLevel,
  type AttendanceExceptionType,
  type AttendanceMode,
  type AttendancePolicyBinding,
  type AttendancePolicyRevision,
  type AttendancePolicyRules,
  type AttendancePolicyStatus,
  type AttendanceRecalculation,
  type AttendanceRecalculationCounts,
  type AttendanceRecalculationPreview,
  attendancePolicyRulesSchema,
  attendanceRulesProblems,
} from '@iok/contracts';
import type { ApiError } from '@/lib/api-client';
import { addDays } from '@/lib/scheduling';

/**
 * Phase 4.8 F4: pure helpers for the attendance policy and recalculation screens. Nothing here
 * decides access, eligibility or attendance: the API authorizes every read and change, re-checks
 * every rule and refuses what it does not allow. These helpers label what the API returned, shape
 * request bodies for the API to validate, and explain the API's refusals. They never fill a policy
 * value in silently (the documented defaults are offered, never applied), never compute
 * attendance, and never retry a refused or uncertain change.
 */

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

// ---------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------

export const MODE_LABEL: Record<AttendanceMode, { label: string; detail: string }> = {
  TIMED: { label: 'Timed', detail: 'Clock in and clock out' },
  PRESENCE: { label: 'Presence', detail: 'Confirm each scheduled occurrence; no clock-out' },
  NONE: { label: 'Not tracked', detail: 'No attendance is captured' },
};

export const POLICY_STATUS: Record<AttendancePolicyStatus, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  ARCHIVED: { label: 'Archived', tone: 'neutral' },
};

export const LEVEL_LABEL: Record<AttendanceBindingLevel, string> = {
  ASSIGNMENT: 'Assignment',
  POSITION: 'Position',
  PROGRAM: 'Program',
  ORGANIZATION: 'Organization default',
};

export const EXCEPTION_TYPE_LABEL: Record<AttendanceExceptionType, string> = {
  MISSING_CLOCK_IN: 'Clock-in not recorded',
  MISSING_CLOCK_OUT: 'Clock-out not recorded',
  DUPLICATE_ATTEMPT: 'Repeated attempt',
  UNSCHEDULED_ATTENDANCE: 'Time outside scheduled duties',
  LATE_START: 'Late start',
  EARLY_DEPARTURE: 'Early departure',
  LONG_SESSION: 'Long session',
  REQUIRED_BREAK_NOT_TAKEN: 'Required break not taken',
  BREAK_END_MISSING: 'Break end not recorded',
  PRESENCE_NOT_CONFIRMED: 'Presence not confirmed',
  PRESENCE_OUTSIDE_WINDOW: 'Presence confirmed outside the window',
  UNSCHEDULED_PRESENCE: 'Presence without a scheduled occurrence',
  AMBIGUOUS_ALLOCATION: 'Time could belong to more than one assignment',
  UNAUTHORIZED_OVERLAP: 'Overlap not authorized',
  SCHEDULE_CHANGED_AFTER_CAPTURE: 'Schedule changed after capture',
  LOCATION_MISMATCH: 'Location did not match',
  NETWORK_UNEXPECTED: 'Unexpected network',
  INCONSISTENT_EVIDENCE: 'Inconsistent records',
};

/** Where a dated record (a revision or a binding) stands on the organization's `today`. */
export type DatedState = 'CURRENT' | 'UPCOMING' | 'ENDED';

export const DATED_STATE: Record<DatedState, { label: string; tone: Tone }> = {
  CURRENT: { label: 'In force today', tone: 'success' },
  UPCOMING: { label: 'Upcoming', tone: 'info' },
  ENDED: { label: 'Ended', tone: 'neutral' },
};

export function datedState(
  record: { effectiveFrom: string; effectiveTo: string | null },
  today: string,
): DatedState {
  if (record.effectiveFrom > today) return 'UPCOMING';
  if (record.effectiveTo !== null && record.effectiveTo < today) return 'ENDED';
  return 'CURRENT';
}

/** Bindings grouped by level in resolution order, each group oldest first (as the API sends). */
export function bindingsByLevel(
  bindings: readonly AttendancePolicyBinding[],
): { level: AttendanceBindingLevel; items: AttendancePolicyBinding[] }[] {
  const order: AttendanceBindingLevel[] = ['ASSIGNMENT', 'POSITION', 'PROGRAM', 'ORGANIZATION'];
  return order
    .map((level) => ({ level, items: bindings.filter((b) => b.level === level) }))
    .filter((g) => g.items.length > 0);
}

// ---------------------------------------------------------------------------------------------
// Effective dates (the API re-checks every one of these)
// ---------------------------------------------------------------------------------------------

/** The earliest date a prospective change (a new revision or binding) may take effect. */
export function earliestProspective(today: string, after?: string): string {
  const tomorrow = addDays(today, 1);
  if (after === undefined) return tomorrow;
  const next = addDays(after, 1);
  return next > tomorrow ? next : tomorrow;
}

/** A message when `date` is not a valid prospective effective date; otherwise null. */
export function prospectiveProblem(date: string, today: string, after?: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Enter a date.';
  if (date <= today) {
    return 'Choose a date after today. Changes for today or earlier go through a recalculation.';
  }
  if (after !== undefined && date <= after) {
    return `Choose a date after ${after}, when the latest one starts.`;
  }
  return null;
}

/**
 * The window a recalculation's effective date may fall in (D-1): today at the latest, at most
 * {@link ATTENDANCE_RECALCULATION_MAX_DAYS_BACK} days back, and after the latest revision starts.
 * `null` when no date is possible (the latest revision starts today or later).
 */
export function recalculationWindow(
  today: string,
  latestFrom: string,
): { earliest: string; latest: string } | null {
  const back = addDays(today, -ATTENDANCE_RECALCULATION_MAX_DAYS_BACK);
  const afterLatest = addDays(latestFrom, 1);
  const earliest = afterLatest > back ? afterLatest : back;
  return earliest > today ? null : { earliest, latest: today };
}

export function recalculationDateProblem(
  date: string,
  window: { earliest: string; latest: string } | null,
): string | null {
  if (window === null) return 'No date is available: the latest revision starts today or later.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Enter a date.';
  if (date > window.latest) return `Choose today (${window.latest}) or earlier.`;
  if (date < window.earliest) return `Choose ${window.earliest} or later.`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// The rules form (every value explicit; documented defaults are offered, never applied)
// ---------------------------------------------------------------------------------------------

export interface RulesForm {
  readonly kiosk: boolean;
  readonly manual: boolean;
  /** TIMED */
  readonly graceLate: string;
  readonly graceEarly: string;
  readonly kioskBreaks: boolean;
  readonly breakClass: '' | 'PAID' | 'UNPAID';
  readonly maxSession: string;
  readonly longSession: string;
  readonly requiredBreaks: readonly { afterMinutes: string; minUnpaidMinutes: string }[];
  /** PRESENCE */
  readonly windowBefore: string;
  readonly windowAfter: string;
  readonly notConfirmedException: boolean;
  /** All modes */
  readonly approvalRequired: boolean;
  readonly blocking: readonly AttendanceExceptionType[];
  readonly employeeRequests: boolean;
}

export const EMPTY_RULES_FORM: RulesForm = {
  kiosk: false,
  manual: false,
  graceLate: '',
  graceEarly: '',
  kioskBreaks: false,
  breakClass: '',
  maxSession: '',
  longSession: '',
  requiredBreaks: [],
  windowBefore: '',
  windowAfter: '',
  notConfirmedException: false,
  approvalRequired: false,
  blocking: [],
  employeeRequests: false,
};

export const DOCUMENTED_DEFAULTS = ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS;

const text = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));

/** The form for an existing revision's rules (to start a new revision from them). */
export function rulesFormFrom(rules: AttendancePolicyRules): RulesForm {
  return {
    kiosk: rules.recordingMethods.includes('KIOSK'),
    manual: rules.recordingMethods.includes('MANUAL'),
    graceLate: text(rules.timed?.graceLateMinutes),
    graceEarly: text(rules.timed?.graceEarlyDepartureMinutes),
    kioskBreaks: rules.breaks?.kioskBreaksEnabled ?? false,
    breakClass: rules.breaks?.classification ?? '',
    maxSession: text(rules.session?.maxSessionMinutes),
    longSession: text(rules.session?.longSessionMinutes),
    requiredBreaks: (rules.session?.requiredBreaks ?? []).map((b) => ({
      afterMinutes: String(b.afterMinutes),
      minUnpaidMinutes: String(b.minUnpaidMinutes),
    })),
    windowBefore: text(rules.presence?.windowBeforeMinutes),
    windowAfter: text(rules.presence?.windowAfterMinutes),
    notConfirmedException: rules.presence?.notConfirmedException ?? false,
    approvalRequired: rules.approval.required,
    blocking: [...rules.approval.blockingExceptionTypes],
    employeeRequests: rules.corrections.employeeRequestsEnabled,
  };
}

/** A whole number as typed; blank is `null`, anything else non-numeric is `NaN` (the schema refuses it). */
function minutes(value: string): number | null {
  const t = value.trim();
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : Number.NaN;
}

/**
 * The rules object the API receives for `mode`. Sections that do not belong to the mode are left
 * out; kiosk actions follow the mode (TIMED: CLOCK, plus BREAK when kiosk breaks are on;
 * PRESENCE: PRESENCE), only when kiosk capture is chosen. Approved fixed values (no rounding,
 * early arrival UNSCHEDULED, FLAG) are the only ones the API accepts and are sent as such.
 * Blank required numbers are sent as missing values, so the API (and the same contract schema
 * here) refuses them rather than inventing one.
 */
export function buildRules(mode: AttendanceMode, f: RulesForm): unknown {
  const recordingMethods = [
    ...(f.kiosk ? (['KIOSK'] as const) : []),
    ...(f.manual ? (['MANUAL'] as const) : []),
  ];
  const kioskActions: string[] = [];
  if (f.kiosk && mode === 'TIMED') {
    kioskActions.push('CLOCK');
    if (f.kioskBreaks) kioskActions.push('BREAK');
  }
  if (f.kiosk && mode === 'PRESENCE') kioskActions.push('PRESENCE');
  const common = {
    recordingMethods,
    kioskActions,
    rounding: 'NONE',
    approval: { required: f.approvalRequired, blockingExceptionTypes: [...f.blocking] },
    corrections: { employeeRequestsEnabled: f.employeeRequests },
  };
  if (mode === 'TIMED') {
    return {
      ...common,
      timed: {
        graceLateMinutes: minutes(f.graceLate),
        graceEarlyDepartureMinutes: minutes(f.graceEarly),
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: {
        kioskBreaksEnabled: f.kioskBreaks,
        classification: f.breakClass === '' ? undefined : f.breakClass,
      },
      session: {
        maxSessionMinutes: minutes(f.maxSession) ?? undefined,
        longSessionMinutes: minutes(f.longSession),
        requiredBreaks: f.requiredBreaks.map((b) => ({
          afterMinutes: minutes(b.afterMinutes) ?? undefined,
          minUnpaidMinutes: minutes(b.minUnpaidMinutes) ?? undefined,
        })),
      },
    };
  }
  if (mode === 'PRESENCE') {
    return {
      ...common,
      presence: {
        windowBeforeMinutes: minutes(f.windowBefore) ?? undefined,
        windowAfterMinutes: minutes(f.windowAfter) ?? undefined,
        outsideWindow: 'FLAG',
        unscheduled: 'FLAG',
        notConfirmedException: f.notConfirmedException,
      },
    };
  }
  return common;
}

/** Field keys of the form, for messages (`rules.session.maxSessionMinutes` → `maxSession`). */
const PATH_FIELD: Record<string, keyof RulesForm> = {
  recordingMethods: 'kiosk',
  kioskActions: 'kiosk',
  'timed.graceLateMinutes': 'graceLate',
  'timed.graceEarlyDepartureMinutes': 'graceEarly',
  'breaks.kioskBreaksEnabled': 'kioskBreaks',
  'breaks.classification': 'breakClass',
  'session.maxSessionMinutes': 'maxSession',
  'session.longSessionMinutes': 'longSession',
  'session.requiredBreaks': 'requiredBreaks',
  'presence.windowBeforeMinutes': 'windowBefore',
  'presence.windowAfterMinutes': 'windowAfter',
  'approval.blockingExceptionTypes': 'blocking',
};

const FIELD_MESSAGE: Partial<Record<keyof RulesForm, string>> = {
  kiosk: 'Choose at least one recording method that suits this mode.',
  graceLate: 'Enter whole minutes from 0 to 240, or leave blank for none.',
  graceEarly: 'Enter whole minutes from 0 to 240, or leave blank for none.',
  breakClass: 'Choose whether breaks are paid or unpaid.',
  maxSession: 'Enter whole minutes from 60 to 1440.',
  longSession:
    'Enter whole minutes from 1 to 1440, shorter than the maximum session, or leave blank for none.',
  requiredBreaks: 'Each required break needs whole minutes: after 1 to 1440, unpaid 1 to 480.',
  windowBefore: 'Enter whole minutes from 0 to 720.',
  windowAfter: 'Enter whole minutes from 0 to 720.',
  blocking: 'Choose each exception type at most once.',
};

/**
 * Field messages for the rules as built, using the same contract schema and compatibility rules
 * as the API (a helpful early message only; the API validates again and decides).
 */
export function rulesFormProblems(
  mode: AttendanceMode,
  rules: unknown,
): Partial<Record<keyof RulesForm, string>> {
  const problems: Partial<Record<keyof RulesForm, string>> = {};
  const parsed = attendancePolicyRulesSchema.safeParse(rules);
  const field = (path: readonly PropertyKey[]): keyof RulesForm => {
    const key = path.map(String).join('.');
    const match = Object.keys(PATH_FIELD)
      .filter((p) => key === p || key.startsWith(`${p}.`))
      .sort((a, b) => b.length - a.length)[0];
    return match ? (PATH_FIELD[match] ?? 'kiosk') : 'kiosk';
  };
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const f = field(issue.path);
      problems[f] ??= FIELD_MESSAGE[f] ?? 'Check this value.';
    }
    return problems;
  }
  for (const [path, message] of attendanceRulesProblems(mode, parsed.data)) {
    const f = field(path);
    problems[f] ??= `This setting ${message}.`;
  }
  return problems;
}

/** Plain-language lines describing a revision's rules (for the read-only views). */
export function describeRules(
  mode: AttendanceMode,
  rules: AttendancePolicyRules,
): { term: string; value: string }[] {
  const mins = (n: number | null) => (n === null ? 'None' : `${n} min`);
  const lines: { term: string; value: string }[] = [
    { term: 'Mode', value: `${MODE_LABEL[mode].label}: ${MODE_LABEL[mode].detail}` },
    {
      term: 'Recording methods',
      value:
        rules.recordingMethods
          .map((m) => (m === 'KIOSK' ? 'Kiosk' : 'Entered by authorized staff'))
          .join(', ') || 'None',
    },
  ];
  if (rules.kioskActions.length > 0) {
    const action = { CLOCK: 'Clock in and out', BREAK: 'Breaks', PRESENCE: 'Confirm presence' };
    lines.push({
      term: 'Kiosk actions',
      value: rules.kioskActions.map((a) => action[a]).join(', '),
    });
  }
  if (rules.timed) {
    lines.push(
      { term: 'Late-start grace', value: mins(rules.timed.graceLateMinutes) },
      { term: 'Early-departure grace', value: mins(rules.timed.graceEarlyDepartureMinutes) },
      { term: 'Early arrival', value: 'Recorded as unscheduled time, never moved to a duty' },
      { term: 'Unscheduled time', value: 'Recorded and flagged, never discarded' },
    );
  }
  if (rules.breaks) {
    lines.push(
      { term: 'Kiosk breaks', value: rules.breaks.kioskBreaksEnabled ? 'Allowed' : 'Not allowed' },
      { term: 'Breaks are', value: rules.breaks.classification === 'PAID' ? 'Paid' : 'Unpaid' },
    );
  }
  if (rules.session) {
    lines.push(
      { term: 'Maximum session', value: `${rules.session.maxSessionMinutes} min` },
      { term: 'Long session after', value: mins(rules.session.longSessionMinutes) },
      {
        term: 'Required breaks',
        value:
          rules.session.requiredBreaks
            .map((b) => `${b.minUnpaidMinutes} min unpaid after ${b.afterMinutes} min`)
            .join('; ') || 'None',
      },
    );
  }
  if (rules.presence) {
    lines.push(
      {
        term: 'Confirmation window',
        value: `${rules.presence.windowBeforeMinutes} min before to ${rules.presence.windowAfterMinutes} min after the start`,
      },
      { term: 'Outside the window or unscheduled', value: 'Recorded and flagged' },
      {
        term: 'Not confirmed',
        value: rules.presence.notConfirmedException ? 'Raises an exception' : 'No exception',
      },
    );
  }
  lines.push(
    { term: 'Rounding', value: 'None' },
    // Recorded, not enforced: nothing in the API or database reads these three settings yet.
    {
      term: 'Approval',
      value: `${rules.approval.required ? 'Required' : 'Not required'}${NOT_ENFORCED}`,
    },
    {
      term: 'Exceptions that block approval',
      value: `${
        rules.approval.blockingExceptionTypes.map((t) => EXCEPTION_TYPE_LABEL[t]).join('; ') ||
        'None'
      }${NOT_ENFORCED}`,
    },
    {
      term: 'Employee correction requests',
      value: `${rules.corrections.employeeRequestsEnabled ? 'Allowed' : 'Not allowed'}${NOT_ENFORCED}`,
    },
  );
  return lines;
}

/**
 * Suffix for the policy settings that are stored but not enforced (approval required, exceptions
 * that block approval, employee correction requests). See the policy editor's notice.
 */
export const NOT_ENFORCED = ' (recorded, not enforced)';

export const BLOCKABLE_EXCEPTION_TYPES = ATTENDANCE_EXCEPTION_TYPES;

/** The latest revision of a policy (revisions arrive in revision order). */
export function latestRevision(
  revisions: readonly AttendancePolicyRevision[],
): AttendancePolicyRevision | undefined {
  return revisions.reduce<AttendancePolicyRevision | undefined>(
    (best, r) => (best === undefined || r.revision > best.revision ? r : best),
    undefined,
  );
}

// ---------------------------------------------------------------------------------------------
// Recalculation
// ---------------------------------------------------------------------------------------------

/**
 * Where a committed recalculation stands. "Requested days re-derived" only says that the
 * re-derivation the API was asked for has run; it never means the attendance is approved,
 * settled or ready for payroll.
 */
export function recalculationProgress(r: AttendanceRecalculation): {
  label: string;
  tone: Tone;
  detail: string;
} {
  if (r.pendingPersonDays > 0) {
    return {
      label: 'Recalculating',
      tone: 'warning',
      detail: `${r.pendingPersonDays} of ${r.requestedPersonDays} Person-days are still waiting to be recalculated. Their approvals are not settled until then.`,
    };
  }
  return {
    label: 'Recalculation finished',
    tone: 'success',
    detail:
      r.requestedPersonDays === 0
        ? 'No Person-day needed recalculating.'
        : `All ${r.requestedPersonDays} requested Person-days have been recalculated. Days whose decisions returned to awaiting decision need a new decision.`,
  };
}

/** Labelled preview counts (estimates: the re-derivation itself decides). */
export function countLines(c: AttendanceRecalculationCounts): { term: string; value: number }[] {
  return [
    { term: 'Person-days to recalculate', value: c.affectedPersonDays },
    { term: 'Person-days whose results would change', value: c.changedPersonDays },
    { term: 'Assignment-days whose results would change', value: c.changedAssignmentDays },
    {
      term: 'Approved decisions returned to awaiting decision',
      value: c.approvalsInvalidated.approved,
    },
    {
      term: 'Rejected decisions returned to awaiting decision',
      value: c.approvalsInvalidated.rejected,
    },
    { term: 'Exceptions that would be raised', value: c.exceptionsRaised },
    { term: 'Open exceptions that would be replaced', value: c.exceptionsSuperseded },
  ];
}

/** Seconds until the preview token expires at `now` (0 once expired). */
export function previewSecondsLeft(preview: AttendanceRecalculationPreview, now: number): number {
  return Math.max(0, Math.floor((Date.parse(preview.expiresAt) - now) / 1000));
}

export function formatCountdown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

/** A refused recalculation that requires a new preview before anything else is tried. */
export function needsNewPreview(error: ApiError | null): boolean {
  return (
    error !== null && (error.code === 'RECALCULATION_PREVIEW_STALE' || error.code === 'CONFLICT')
  );
}

/** A network failure or server error: the outcome is unknown (the key is kept). */
export function outcomeUnknown(error: ApiError | null): boolean {
  return error !== null && (error.status === 0 || error.status >= 500);
}

export const POLICY_ERROR_TITLE: Record<string, string> = {
  RECALCULATION_PREVIEW_STALE: 'Preview again',
  RECALCULATION_NOT_ELIGIBLE: 'This recalculation is not allowed',
  RECALCULATION_OUT_OF_RANGE: 'This date cannot be recalculated',
  RECALCULATION_LIMIT_EXCEEDED: 'Too many Person-days',
  RECALCULATION_SESSION_RULES_CHANGED: 'Session rules cannot change in a recalculation',
  RECALCULATION_BUSY: 'Another recalculation is running',
  RETROACTIVE_CHANGE_REQUIRES_RECALCULATION: 'This date needs a recalculation',
  POLICY_BINDING_CONFLICT: 'The binding could not be saved',
  POLICY_NOT_ACTIVE: 'This policy is archived',
  CONFLICT: 'This changed since you loaded it',
  FORBIDDEN: 'Not permitted',
};
