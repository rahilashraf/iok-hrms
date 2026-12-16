import type {
  AttendancePolicyDiagnostic,
  KioskAttendanceState,
  CoverageRefusalCode,
  CoverageWarningCode,
  ActivationCounts,
  UnknownIssueDates,
  EligibilityFinding,
  PublicationProblem,
  PublicationWarning,
  ScheduleImpact,
  AssignmentCandidate,
  DuplicateCandidate,
  EngagementCandidate,
  ErrorCode,
  FieldError,
  Undeliverable,
} from '@iok/contracts';

interface ErrorDefinition {
  readonly status: number;
  readonly title: string;
}

/** HTTP status and human title for every error code. Titles never vary per occurrence. */
export const ERROR_DEFINITIONS: Readonly<Record<ErrorCode, ErrorDefinition>> = {
  BAD_REQUEST: { status: 400, title: 'Bad request' },
  VALIDATION_FAILED: { status: 400, title: 'Validation failed' },
  MALFORMED_JSON: { status: 400, title: 'Malformed JSON body' },
  INVALID_TOKEN: { status: 400, title: 'Invalid or expired link' },
  UNAUTHENTICATED: { status: 401, title: 'Authentication required' },
  INVALID_CREDENTIALS: { status: 401, title: 'Sign-in failed' },
  MFA_CHALLENGE_INVALID: { status: 401, title: 'Sign-in step expired' },
  MFA_CODE_INVALID: { status: 401, title: 'Verification failed' },
  FORBIDDEN: { status: 403, title: 'Forbidden' },
  MFA_REQUIRED: { status: 403, title: 'Multi-factor authentication required' },
  CSRF_REJECTED: { status: 403, title: 'Request rejected' },
  NOT_FOUND: { status: 404, title: 'Not found' },
  ROUTE_NOT_FOUND: { status: 404, title: 'Route not found' },
  METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed' },
  CONFLICT: { status: 409, title: 'Conflict' },
  POSSIBLE_DUPLICATE: { status: 409, title: 'Possible duplicate' },
  SCHEDULE_IMPACT: { status: 409, title: 'Scheduled duties would be affected' },
  OCCURRENCE_STARTED: { status: 409, title: 'Duty already started' },
  OCCURRENCE_ALREADY_SCHEDULED: { status: 409, title: 'Date already scheduled' },
  SLOT_HOLDER_LIMIT: { status: 409, title: 'Too many holders for the slot' },
  SUB_INTERVAL_OUTSIDE_SLOT: { status: 422, title: 'Sub-interval outside the slot' },
  SLOT_CLASSIFICATION_REQUIRED: { status: 409, title: 'Slot classification required' },
  PUBLICATION_BLOCKED: { status: 422, title: 'Publication blocked' },
  WARNINGS_UNACKNOWLEDGED: { status: 409, title: 'Warnings not acknowledged' },
  SCHEDULE_IMPACT_CHANGED: { status: 409, title: 'Schedule impact changed' },
  PUBLICATION_PREVIEW_STALE: { status: 409, title: 'Publication preview out of date' },
  MOVE_PREVIEW_STALE: { status: 409, title: 'Move preview out of date' },
  ISSUE_DATES_REQUIRED: { status: 409, title: 'Qualification issue dates required' },
  ASSIGNMENT_HAS_STARTED_DUTIES: { status: 409, title: 'Assignment has started duties' },
  NOT_ELIGIBLE: { status: 422, title: 'Not eligible' },
  CLASSIFICATION_INCOMPLETE: { status: 409, title: 'Classification incomplete' },
  ACTIVATION_COUNTS_CHANGED: { status: 409, title: 'Activation counts changed' },
  COVERAGE_OUTSIDE_DUTY: { status: 409, title: 'Coverage outside the duty' },
  RETROACTIVE_CHANGE_REQUIRES_RECALCULATION: {
    status: 400,
    title: 'Retroactive change requires recalculation',
  },
  POLICY_BINDING_CONFLICT: { status: 409, title: 'Policy binding conflict' },
  POLICY_NOT_ACTIVE: { status: 409, title: 'Policy not active' },
  POLICY_UNRESOLVED: { status: 409, title: 'No attendance policy applies' },
  POLICY_CONTEXT_UNRELIABLE: { status: 409, title: 'Assignment history insufficient' },
  POLICY_RESOLUTION_CONFLICT: { status: 409, title: 'Conflicting attendance policies' },
  ASSIGNMENT_NOT_IN_EFFECT: { status: 409, title: 'Assignment not in effect' },
  KIOSK_IDENTIFICATION_FAILED: { status: 401, title: 'Number or PIN not recognised' },
  KIOSK_THROTTLED: { status: 429, title: 'Too many attempts on this device' },
  DEVICE_NOT_REGISTERED: { status: 401, title: 'This device is not registered' },
  DEVICE_SUSPENDED: { status: 403, title: 'This device is suspended' },
  ENROLLMENT_INVALID: { status: 401, title: 'Enrollment code not accepted' },
  ROTATION_INVALID: { status: 401, title: 'Rotation not accepted' },
  NETWORK_MODE_NOT_AUTHORIZED: { status: 400, title: 'Network mode not authorized' },
  REPLAY_NOT_ALLOWED: { status: 409, title: 'Replay not allowed' },
  INTERACTION_EXPIRED: { status: 401, title: 'Interaction expired' },
  // Batch 4.3A: attendance capture.
  ALREADY_CLOCKED_IN: { status: 409, title: 'Already clocked in' },
  NOT_CLOCKED_IN: { status: 409, title: 'Not clocked in' },
  BREAK_ALREADY_OPEN: { status: 409, title: 'Break already started' },
  NO_OPEN_BREAK: { status: 409, title: 'No break in progress' },
  NO_STALE_SESSION: { status: 409, title: 'No earlier session to replace' },
  SESSION_MAX_EXCEEDED: { status: 409, title: 'Session limit exceeded' },
  SESSION_RULES_UNAVAILABLE: { status: 409, title: 'Clocking in is not configured' },
  ACTION_NOT_PERMITTED: { status: 403, title: 'Action not permitted' },
  ALREADY_CONFIRMED: { status: 409, title: 'Already confirmed' },
  OCCURRENCE_NOT_ELIGIBLE: { status: 409, title: 'Not available to confirm' },
  SELF_ENTRY: { status: 403, title: 'Not permitted for your own attendance' },
  ATTENDANCE_TIME_INVALID: { status: 400, title: 'Invalid attendance time' },
  ATTENDANCE_CHRONOLOGY: { status: 409, title: 'Attendance sequence conflict' },
  EXCEPTION_STATE: { status: 409, title: 'Exception status does not allow this' },
  CORRECTION_REQUEST_STATE: { status: 409, title: 'Correction request already closed' },
  CORRECTION_REQUEST_LIMIT: { status: 409, title: 'Too many open correction requests' },
  SELF_APPROVAL: { status: 403, title: 'Not permitted for your own request' },
  ALREADY_SUPERSEDED: { status: 409, title: 'Evidence already corrected' },
  ATTENDANCE_SESSION_OPEN: { status: 409, title: 'Session still open' },
  EVENT_VOIDED: { status: 409, title: 'Evidence voided' },
  VOID_NOT_SUPPORTED: { status: 409, title: 'Void not supported' },
  NO_CORRECTION_TO_REVERT: { status: 409, title: 'No correction to revert' },
  EVENT_NOT_IN_SESSION: { status: 409, title: 'Evidence belongs to no session' },
  ATTENDANCE_DATE_CHANGE: { status: 409, title: 'Session date would change' },
  ATTENDANCE_OVERLAP: { status: 409, title: 'Attendance would overlap' },
  ATTENDANCE_CORRECTION_AMBIGUOUS: { status: 409, title: 'Correction target is ambiguous' },
  CORRECTION_NOT_APPLICABLE: { status: 409, title: 'Correction not applicable' },
  CORRECTION_REQUEST_STALE: { status: 409, title: 'Correction request out of date' },
  CORRECTION_OUT_OF_RANGE: { status: 409, title: 'Correction out of range' },
  ATTENDANCE_CHANGED: { status: 409, title: 'Attendance changed' },
  APPROVAL_STATE: { status: 409, title: 'Approval status does not allow this' },
  RECALCULATION_NOT_ELIGIBLE: { status: 409, title: 'Policy not eligible for recalculation' },
  RECALCULATION_OUT_OF_RANGE: { status: 400, title: 'Recalculation date out of range' },
  RECALCULATION_LIMIT_EXCEEDED: { status: 409, title: 'Recalculation too large' },
  RECALCULATION_SESSION_RULES_CHANGED: { status: 409, title: 'Session rules cannot change' },
  RECALCULATION_PREVIEW_STALE: { status: 409, title: 'Recalculation preview out of date' },
  RECALCULATION_BUSY: { status: 409, title: 'Another recalculation is running' },
  ATTENDANCE_POLICY_CHANGED: { status: 409, title: 'Attendance policy changed' },
  RECOVERY_BREAKS_VOIDED: { status: 409, title: 'Recovery would drop voided breaks' },
  ALLOCATION_NOT_APPLICABLE: { status: 409, title: 'Allocation not applicable' },
  ATTENDANCE_RECOMPUTE_PENDING: { status: 409, title: 'Attendance recomputation pending' },
  ATTENDANCE_NUMBER_UNAVAILABLE: { status: 409, title: 'Attendance number unavailable' },
  ATTENDANCE_NUMBER_EXHAUSTED: { status: 409, title: 'No attendance numbers left' },
  ATTENDANCE_NUMBER_REQUIRED: { status: 409, title: 'Attendance number required' },
  PAYLOAD_TOO_LARGE: { status: 413, title: 'Payload too large' },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, title: 'Unsupported media type' },
  RATE_LIMITED: { status: 429, title: 'Too many requests' },
  INTERNAL_ERROR: { status: 500, title: 'Internal server error' },
  SERVICE_UNAVAILABLE: { status: 503, title: 'Service unavailable' },
};

export interface AppExceptionOptions {
  /** Client-safe explanation. Must not contain secrets, internal names or raw input. */
  readonly detail?: string;
  readonly errors?: readonly FieldError[];
  /** Extra response headers (e.g. `Retry-After`). */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * `POSSIBLE_DUPLICATE` extension members (rendered at the top level of the problem). Only
   * candidates the caller may see; never matched values.
   */
  readonly duplicate?: PossibleDuplicateExtension;
  /** Phase 3: `SCHEDULE_IMPACT` and same-assignment overlap extensions (client-safe ids). */
  readonly schedule?: ScheduleExtension;
  /** Internal cause for server-side logs only; never sent to clients. */
  readonly cause?: unknown;
}

export interface PossibleDuplicateExtension {
  readonly subject: 'person' | 'engagement' | 'assignment';
  readonly candidates: readonly (DuplicateCandidate | EngagementCandidate | AssignmentCandidate)[];
  readonly hiddenCandidates: boolean;
  readonly duplicateConfirmationToken?: string;
}

export interface ScheduleExtension {
  readonly scheduleImpact?: ScheduleImpact;
  readonly scheduleOverlaps?: readonly { occurrenceId: string; localDate: string }[];
  /** Batch 3.2: `PUBLICATION_BLOCKED` problems and `WARNINGS_UNACKNOWLEDGED` warnings. */
  readonly publicationProblems?: readonly PublicationProblem[];
  readonly publicationWarnings?: readonly PublicationWarning[];
  /** Batch 3.5 (R5.2): the undeliverable recipients the caller may see. */
  readonly undeliverable?: Undeliverable;
  /** Batch 3.4A: `NOT_ELIGIBLE` findings and `ACTIVATION_COUNTS_CHANGED` counts. */
  readonly eligibilityFindings?: readonly EligibilityFinding[];
  readonly activationCounts?: ActivationCounts;
  /** Batch 3.8C (D-4): `ISSUE_DATES_REQUIRED`, the qualification records to correct. */
  readonly unknownIssueDates?: UnknownIssueDates;
  /** Batch 3.4B: why a substitute is refused, or which coverage warnings need acknowledging. */
  readonly coverageRefusals?: readonly CoverageRefusalCode[];
  readonly coverageWarnings?: readonly CoverageWarningCode[];
  /** Batch 4.1: the policy-resolution diagnostic (ids and levels only). */
  readonly attendancePolicyDiagnostic?: AttendancePolicyDiagnostic;
  /** Batch 4.3A: the authenticated Person's own kiosk state with a refused capture. */
  readonly attendanceState?: KioskAttendanceState;
  /** Batch 4.4: with `ALREADY_CONFIRMED`, the existing confirmation's instant (ISO). */
  readonly presenceConfirmedAt?: string;
}

/**
 * The exception application code throws for expected failures. Everything in it except
 * `cause` is considered client-safe and is rendered as `application/problem+json`.
 */
export class AppException extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly detail: string | undefined;
  readonly errors: readonly FieldError[] | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly duplicate: PossibleDuplicateExtension | undefined;
  readonly schedule: ScheduleExtension | undefined;

  constructor(code: ErrorCode, options: AppExceptionOptions = {}) {
    super(options.detail ?? ERROR_DEFINITIONS[code].title, { cause: options.cause });
    this.name = 'AppException';
    this.code = code;
    this.status = ERROR_DEFINITIONS[code].status;
    this.detail = options.detail;
    this.errors = options.errors;
    this.headers = options.headers ?? {};
    this.duplicate = options.duplicate;
    this.schedule = options.schedule;
  }
}
