import {
  ATTENDANCE_EXCEPTION_TYPES,
  type AttendancePolicyRules,
  type AttendanceRecalculation,
  type AttendanceRecalculationCounts,
  attendancePolicyRulesSchema,
} from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api-client';
import {
  bindingsByLevel,
  buildRules,
  countLines,
  datedState,
  describeRules,
  EMPTY_RULES_FORM,
  EXCEPTION_TYPE_LABEL,
  earliestProspective,
  formatCountdown,
  latestRevision,
  needsNewPreview,
  outcomeUnknown,
  previewSecondsLeft,
  prospectiveProblem,
  recalculationDateProblem,
  recalculationProgress,
  recalculationWindow,
  rulesFormFrom,
  rulesFormProblems,
} from './attendance-policies';

const TODAY = '2026-12-20';
const ID = '11111111-1111-4111-8111-111111111111';

const timed: AttendancePolicyRules = {
  recordingMethods: ['KIOSK', 'MANUAL'],
  kioskActions: ['CLOCK', 'BREAK'],
  timed: {
    graceLateMinutes: 5,
    graceEarlyDepartureMinutes: null,
    earlyArrival: 'UNSCHEDULED',
    unscheduledTimed: 'FLAG',
  },
  breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
  session: {
    maxSessionMinutes: 960,
    longSessionMinutes: null,
    requiredBreaks: [{ afterMinutes: 300, minUnpaidMinutes: 30 }],
  },
  rounding: 'NONE',
  approval: { required: true, blockingExceptionTypes: ['MISSING_CLOCK_OUT'] },
  corrections: { employeeRequestsEnabled: true },
};

const presence: AttendancePolicyRules = {
  recordingMethods: ['KIOSK'],
  kioskActions: ['PRESENCE'],
  presence: {
    windowBeforeMinutes: 30,
    windowAfterMinutes: 60,
    outsideWindow: 'FLAG',
    unscheduled: 'FLAG',
    notConfirmedException: true,
  },
  rounding: 'NONE',
  approval: { required: false, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: false },
};

const counts = (over: Partial<AttendanceRecalculationCounts> = {}) => ({
  affectedPersonDays: 4,
  changedPersonDays: 2,
  changedAssignmentDays: 3,
  approvalsInvalidated: { approved: 1, rejected: 0 },
  exceptionsRaised: 1,
  exceptionsSuperseded: 0,
  ...over,
});

describe('dated state and bindings', () => {
  it('places a revision or binding relative to the organization date', () => {
    expect(datedState({ effectiveFrom: '2026-12-21', effectiveTo: null }, TODAY)).toBe('UPCOMING');
    expect(datedState({ effectiveFrom: '2026-12-01', effectiveTo: null }, TODAY)).toBe('CURRENT');
    expect(datedState({ effectiveFrom: '2026-12-01', effectiveTo: TODAY }, TODAY)).toBe('CURRENT');
    expect(datedState({ effectiveFrom: '2026-12-01', effectiveTo: '2026-12-19' }, TODAY)).toBe(
      'ENDED',
    );
  });

  it('groups bindings in resolution order and leaves out empty levels', () => {
    const b = (level: 'ASSIGNMENT' | 'PROGRAM' | 'ORGANIZATION') => ({
      id: ID,
      bindingKey: ID,
      policyId: ID,
      level,
      targetId: ID,
      effectiveFrom: TODAY,
      effectiveTo: null,
      supersedesId: null,
      reason: 'r',
      createdById: ID,
      createdAt: '2026-12-01T00:00:00Z',
      version: 1,
    });
    const groups = bindingsByLevel([b('ORGANIZATION'), b('ASSIGNMENT'), b('PROGRAM')]);
    expect(groups.map((g) => g.level)).toEqual(['ASSIGNMENT', 'PROGRAM', 'ORGANIZATION']);
  });

  it('finds the latest revision whatever the order', () => {
    const r = (revision: number) => ({ revision }) as Parameters<typeof latestRevision>[0][number];
    expect(latestRevision([r(1), r(3), r(2)])?.revision).toBe(3);
    expect(latestRevision([])).toBeUndefined();
  });
});

describe('prospective dates (P4-D34)', () => {
  it('starts tomorrow at the earliest, or after the latest revision', () => {
    expect(earliestProspective(TODAY)).toBe('2026-12-21');
    expect(earliestProspective(TODAY, '2026-12-01')).toBe('2026-12-21');
    expect(earliestProspective(TODAY, '2027-01-05')).toBe('2027-01-06');
  });

  it('refuses today, the past and dates not after the latest revision', () => {
    expect(prospectiveProblem(TODAY, TODAY)).toMatch(/after today/);
    expect(prospectiveProblem('2026-12-01', TODAY)).toMatch(/recalculation/);
    expect(prospectiveProblem('2027-01-05', TODAY, '2027-01-05')).toMatch(/after 2027-01-05/);
    expect(prospectiveProblem('', TODAY)).toBe('Enter a date.');
    expect(prospectiveProblem('2026-12-21', TODAY)).toBeNull();
  });
});

describe('recalculation window (D-1)', () => {
  it('is today back to 62 days, after the latest revision starts', () => {
    expect(recalculationWindow(TODAY, '2026-01-01')).toEqual({
      earliest: '2026-10-19',
      latest: TODAY,
    });
    expect(recalculationWindow(TODAY, '2026-12-10')).toEqual({
      earliest: '2026-12-11',
      latest: TODAY,
    });
  });

  it('has no date when the latest revision starts today or later', () => {
    expect(recalculationWindow(TODAY, TODAY)).toBeNull();
    expect(recalculationWindow(TODAY, '2027-01-01')).toBeNull();
    expect(recalculationDateProblem(TODAY, null)).toMatch(/No date/);
  });

  it('explains dates outside the window', () => {
    const w = recalculationWindow(TODAY, '2026-12-10');
    expect(recalculationDateProblem('2026-12-21', w)).toMatch(/today/);
    expect(recalculationDateProblem('2026-12-10', w)).toMatch(/2026-12-11 or later/);
    expect(recalculationDateProblem('2026-12-15', w)).toBeNull();
  });
});

describe('rules form', () => {
  it('round-trips TIMED rules exactly (no value invented or lost)', () => {
    const built = buildRules('TIMED', rulesFormFrom(timed));
    expect(attendancePolicyRulesSchema.parse(built)).toEqual(timed);
    expect(rulesFormProblems('TIMED', built)).toEqual({});
  });

  it('round-trips PRESENCE rules exactly', () => {
    const built = buildRules('PRESENCE', rulesFormFrom(presence));
    expect(attendancePolicyRulesSchema.parse(built)).toEqual(presence);
  });

  it('never fills in a documented default: blank required values are refused', () => {
    const form = { ...EMPTY_RULES_FORM, manual: true };
    const problems = rulesFormProblems('TIMED', buildRules('TIMED', form));
    expect(problems.maxSession).toMatch(/60 to 1440/);
    expect(problems.breakClass).toMatch(/paid or unpaid/);
    const p2 = rulesFormProblems('PRESENCE', buildRules('PRESENCE', form));
    expect(p2.windowBefore).toBeDefined();
    expect(p2.windowAfter).toBeDefined();
  });

  it('requires a recording method', () => {
    expect(rulesFormProblems('NONE', buildRules('NONE', EMPTY_RULES_FORM)).kiosk).toBeDefined();
    expect(
      rulesFormProblems('NONE', buildRules('NONE', { ...EMPTY_RULES_FORM, manual: true })),
    ).toEqual({});
  });

  it('derives kiosk actions from the mode and leaves out sections of other modes', () => {
    const form = { ...rulesFormFrom(timed) };
    const asPresence = buildRules('PRESENCE', {
      ...form,
      windowBefore: '10',
      windowAfter: '10',
    }) as Record<string, unknown>;
    expect(asPresence.kioskActions).toEqual(['PRESENCE']);
    expect(asPresence).not.toHaveProperty('timed');
    expect(asPresence).not.toHaveProperty('session');
    const noKiosk = buildRules('TIMED', { ...form, kiosk: false, kioskBreaks: false }) as {
      kioskActions: string[];
    };
    expect(noKiosk.kioskActions).toEqual([]);
  });

  it('refuses non-numeric and out-of-range minutes rather than guessing', () => {
    const form = { ...rulesFormFrom(timed), graceLate: '5.5', maxSession: '30' };
    const problems = rulesFormProblems('TIMED', buildRules('TIMED', form));
    expect(problems.graceLate).toBeDefined();
    expect(problems.maxSession).toBeDefined();
  });

  it('describes fixed values without implying they can change', () => {
    const lines = describeRules('TIMED', timed);
    const value = (term: string) => lines.find((l) => l.term === term)?.value;
    expect(value('Rounding')).toBe('None');
    expect(value('Unscheduled time')).toMatch(/never discarded/);
    expect(value('Required breaks')).toBe('30 min unpaid after 300 min');
    expect(value('Exceptions that block approval')).toBe(
      'Clock-out not recorded (recorded, not enforced)',
    );
  });

  it('marks the three stored-but-unenforced settings as not enforced', () => {
    const lines = describeRules('TIMED', timed);
    for (const term of [
      'Approval',
      'Exceptions that block approval',
      'Employee correction requests',
    ]) {
      expect(lines.find((l) => l.term === term)?.value).toMatch(/\(recorded, not enforced\)$/);
    }
    // Every other line describes an enforced value and carries no such note.
    for (const l of lines.filter(
      (x) =>
        !['Approval', 'Exceptions that block approval', 'Employee correction requests'].includes(
          x.term,
        ),
    )) {
      expect(l.value).not.toMatch(/not enforced/);
    }
  });

  it('round-trips the unenforced settings unchanged into a new revision', () => {
    const stored = {
      ...timed,
      approval: {
        required: true,
        blockingExceptionTypes: [...timed.approval.blockingExceptionTypes],
      },
      corrections: { employeeRequestsEnabled: true },
    };
    const rebuilt = buildRules('TIMED', rulesFormFrom(stored)) as {
      approval: unknown;
      corrections: unknown;
    };
    expect(rebuilt.approval).toEqual(stored.approval);
    expect(rebuilt.corrections).toEqual(stored.corrections);
  });

  it('labels every exception type', () => {
    for (const t of ATTENDANCE_EXCEPTION_TYPES) expect(EXCEPTION_TYPE_LABEL[t]).toBeTruthy();
  });
});

describe('recalculation presentation', () => {
  const rec = (over: Partial<AttendanceRecalculation> = {}): AttendanceRecalculation => ({
    id: ID,
    policyId: ID,
    revisionId: ID,
    revision: 2,
    effectiveFrom: '2026-12-15',
    committedOn: TODAY,
    reason: 'r',
    createdById: ID,
    createdAt: '2026-12-20T15:00:00Z',
    previewed: counts(),
    requestedPersonDays: 4,
    pendingPersonDays: 0,
    ...over,
  });

  it('shows pending recalculation as not settled', () => {
    const p = recalculationProgress(rec({ pendingPersonDays: 3 }));
    expect(p.label).toBe('Recalculating');
    expect(p.detail).toMatch(/3 of 4/);
    expect(p.detail).toMatch(/not settled/);
  });

  it('never describes a finished recalculation as approved, settled or payroll-ready', () => {
    for (const r of [rec(), rec({ requestedPersonDays: 0 }), rec({ pendingPersonDays: 2 })]) {
      const p = recalculationProgress(r);
      expect(`${p.label} ${p.detail}`).not.toMatch(/payroll|payable|approved\b|is settled/i);
    }
  });

  it('labels every preview count', () => {
    const lines = countLines(counts());
    expect(lines).toHaveLength(7);
    expect(lines.find((l) => l.term.startsWith('Approved decisions'))?.value).toBe(1);
  });

  it('counts the token lifetime down and stops at zero', () => {
    const preview = {
      policyId: ID,
      effectiveFrom: '2026-12-15',
      today: TODAY,
      counts: counts(),
      previewToken: 'rc1.x.y',
      expiresAt: '2026-12-20T15:15:00.000Z',
    };
    expect(previewSecondsLeft(preview, Date.parse('2026-12-20T15:00:00Z'))).toBe(900);
    expect(previewSecondsLeft(preview, Date.parse('2026-12-20T15:16:00Z'))).toBe(0);
    expect(formatCountdown(125)).toBe('2:05');
  });
});

describe('refusals', () => {
  const err = (status: number, code: string) => new ApiError(status, code, 'x', [], null, null);

  it('asks for a new preview after a stale preview or a changed policy', () => {
    expect(needsNewPreview(err(409, 'RECALCULATION_PREVIEW_STALE'))).toBe(true);
    expect(needsNewPreview(err(409, 'CONFLICT'))).toBe(true);
    expect(needsNewPreview(err(409, 'RECALCULATION_BUSY'))).toBe(false);
    expect(needsNewPreview(null)).toBe(false);
  });

  it('treats network failures and server errors as unknown outcomes only', () => {
    expect(outcomeUnknown(err(0, 'INTERNAL_ERROR'))).toBe(true);
    expect(outcomeUnknown(err(503, 'SERVICE_UNAVAILABLE'))).toBe(true);
    expect(outcomeUnknown(err(409, 'RECALCULATION_PREVIEW_STALE'))).toBe(false);
    expect(outcomeUnknown(err(403, 'FORBIDDEN'))).toBe(false);
  });
});
