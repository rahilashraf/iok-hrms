import type { AttendanceDayListItem, AttendanceTimesheet } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  approvalChip,
  assignmentPeriodNote,
  dayFigures,
  dayNotFinal,
  derivationChips,
  mondayOf,
  parsePeriod,
  periodBounds,
  periodLabel,
  periodQuery,
  rowFigures,
  rowStatus,
  rowTimes,
  shiftPeriod,
  timesheetSummary,
} from './attendance-lists';
import { PermissionSet, programTimesheetsVisible } from './navigation';

const P = '00000000-0000-4000-8000-000000000001';
const A = '00000000-0000-4000-8000-0000000000a1';
const H = 3_600_000;

function row(over: Partial<AttendanceDayListItem> = {}): AttendanceDayListItem {
  return {
    personId: P,
    visibility: 'FULL',
    status: 'CLOCKED_OUT',
    sessions: { count: 1, firstStartAt: '2026-12-14T13:00:00Z', lastEndAt: '2026-12-14T21:00:00Z' },
    derivation: { state: 'FULL', current: true, recomputePending: false },
    totals: {
      netUniqueMs: 7.5 * H,
      uniqueScheduledMs: 8 * H,
      physicalMs: 8 * H,
      unscheduledMs: 0,
      presence: { expected: 0, confirmed: 0, flagged: 0 },
    },
    coveredSessionMs: null,
    assignments: [],
    exceptions: { open: 0, blocking: 0 },
    ...over,
  };
}

const clipped = (over: Partial<AttendanceDayListItem> = {}) =>
  row({ visibility: 'CLIPPED', status: null, totals: null, coveredSessionMs: 2 * H, ...over });

const assignment = (
  over: Partial<AttendanceDayListItem['assignments'][number]> = {},
): AttendanceDayListItem['assignments'][number] => ({
  assignmentId: A,
  programId: null,
  state: 'FULL',
  attributedMs: H,
  attributedScheduledMs: H,
  presence: null,
  approvalStatus: 'PENDING',
  settled: false,
  ...over,
});

describe('daily list rows', () => {
  it('shows a live status only for FULL rows, and never "absent"', () => {
    expect(rowStatus(row({ status: 'NOT_CLOCKED_IN' }))?.label).toBe('No clock-in recorded');
    expect(rowStatus(row({ status: 'ON_BREAK' }))?.label).toBe('On break');
    expect(rowStatus(clipped())).toBeNull();
    // Even if a CLIPPED row somehow carried a status, it is never shown.
    expect(rowStatus(clipped({ status: 'CLOCKED_IN' }))).toBeNull();
    for (const s of [
      'NOT_CLOCKED_IN',
      'CLOCKED_IN',
      'ON_BREAK',
      'CLOCKED_OUT',
      'UNRESOLVED',
    ] as const) {
      expect(rowStatus(row({ status: s }))!.label.toLowerCase()).not.toMatch(/absent|present/);
    }
  });

  it('describes a missing end from the FULL status only', () => {
    const open = { count: 1, firstStartAt: '2026-12-14T13:00:00Z', lastEndAt: null };
    expect(rowTimes(row({ status: 'CLOCKED_IN', sessions: open })).end).toBe('Still clocked in');
    expect(rowTimes(row({ status: 'UNRESOLVED', sessions: open })).end).toBe('Unresolved');
    // CLIPPED never says a session is open.
    expect(rowTimes(clipped({ status: 'CLOCKED_IN', sessions: open })).end).toBe('Not recorded');
    expect(
      rowTimes(row({ sessions: { count: 0, firstStartAt: null, lastEndAt: null } })),
    ).toMatchObject({ start: 'None recorded', end: 'None recorded' });
  });

  it('labels FULL times as clock events and CLIPPED times as boundaries within duties', () => {
    expect(rowTimes(row())).toMatchObject({
      startTerm: 'First clock-in',
      endTerm: 'Last clock-out',
    });
    const c = rowTimes(clipped());
    expect(c.startTerm).toBe('Earliest time within your duties');
    expect(c.endTerm).toBe('Latest time within your duties');
    expect(`${c.startTerm} ${c.endTerm}`).not.toMatch(/clock/i);
  });

  it('shows the API figures, or "Not calculated", and only covered time when CLIPPED', () => {
    expect(rowFigures(row())).toEqual([
      { term: 'Worked', value: '7 h 30 min' },
      { term: 'Scheduled (not time worked)', value: '8 h' },
    ]);
    expect(rowFigures(row({ totals: null })).map((f) => f.value)).toEqual([
      'Not calculated',
      'Not calculated',
    ]);
    expect(rowFigures(clipped())).toEqual([{ term: 'Clocked within your duties', value: '2 h' }]);
    expect(rowFigures(clipped({ coveredSessionMs: null }))[0]!.value).toBe('Not calculated');
  });

  it('flags pending, non-final and exception states', () => {
    const labels = (d: AttendanceDayListItem) =>
      derivationChips(d.derivation, d.exceptions).map((c) => c.label);
    expect(labels(row())).toEqual([]);
    expect(
      labels(
        row({
          derivation: { state: 'PROVISIONAL', current: false, recomputePending: true },
          exceptions: { open: 3, blocking: 1 },
        }),
      ),
    ).toEqual(['Recalculation pending', 'Provisional', '1 blocking approval', '2 open exceptions']);
    expect(
      labels(row({ derivation: { state: 'NONE', current: false, recomputePending: false } })),
    ).toEqual(['No calculation yet']);
    expect(labels(row({ exceptions: { open: 1, blocking: 0 } }))).toEqual(['1 open exception']);
  });

  it('distinguishes decisions from settlement and never says payroll-ready', () => {
    const all = [
      approvalChip(assignment({ approvalStatus: null, settled: null })),
      approvalChip(assignment({ approvalStatus: 'PENDING', settled: false })),
      approvalChip(assignment({ approvalStatus: 'REJECTED', settled: false })),
      approvalChip(assignment({ approvalStatus: 'APPROVED', settled: false })),
      approvalChip(assignment({ approvalStatus: 'APPROVED', settled: true })),
    ].map((c) => c.label);
    expect(all).toEqual([
      'No approval record',
      'Awaiting decision',
      'Rejected',
      'Approved · not settled',
      'Approved · settled',
    ]);
    for (const l of all) expect(l.toLowerCase()).not.toMatch(/payroll|payable|ready/);
  });
});

describe('periods', () => {
  it('finds Mondays and adds days across month and year ends', () => {
    expect(mondayOf('2026-12-20')).toBe('2026-12-14'); // Sunday
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(mondayOf('2027-01-01')).toBe('2026-12-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('parses the address, snapping weeks to Monday and defaulting to this week', () => {
    const today = '2026-12-20';
    const none = { week: null, from: null, to: null };
    expect(parsePeriod(none, today)).toEqual({
      period: { kind: 'WEEK', week: '2026-12-14' },
      problem: null,
    });
    expect(parsePeriod({ ...none, week: '2026-12-10' }, today).period).toEqual({
      kind: 'WEEK',
      week: '2026-12-07',
    });
    expect(parsePeriod({ ...none, week: 'nope' }, today).problem).toMatch(/not a valid date/);
    expect(parsePeriod({ ...none, from: '2026-12-01', to: '2026-12-31' }, today).period).toEqual({
      kind: 'CUSTOM',
      from: '2026-12-01',
      to: '2026-12-31',
    });
    // 32 days: refused (the API's limit is 31), and the default week is shown instead.
    const long = parsePeriod({ ...none, from: '2026-12-01', to: '2027-01-01' }, today);
    expect(long.problem).toMatch(/at most 31 days/);
    expect(long.period).toEqual({ kind: 'WEEK', week: '2026-12-14' });
    expect(parsePeriod({ ...none, from: '2026-12-10', to: '2026-12-01' }, today).problem).toMatch(
      /must not be after/,
    );
    expect(parsePeriod({ ...none, from: '2026-12-10' }, today).problem).toBe('Enter both dates.');
  });

  it('builds API queries and moves by a week or by the range length', () => {
    expect(periodQuery({ kind: 'WEEK', week: '2026-12-14' })).toEqual({ week: '2026-12-14' });
    expect(periodQuery({ kind: 'CUSTOM', from: '2026-12-01', to: '2026-12-03' })).toEqual({
      from: '2026-12-01',
      to: '2026-12-03',
    });
    expect(periodBounds({ kind: 'WEEK', week: '2026-12-28' })).toEqual({
      from: '2026-12-28',
      to: '2027-01-03',
    });
    expect(shiftPeriod({ kind: 'WEEK', week: '2026-12-14' }, 1)).toEqual({
      kind: 'WEEK',
      week: '2026-12-21',
    });
    expect(shiftPeriod({ kind: 'CUSTOM', from: '2026-12-01', to: '2026-12-03' }, -1)).toEqual({
      kind: 'CUSTOM',
      from: '2026-11-28',
      to: '2026-11-30',
    });
    expect(periodLabel({ kind: 'WEEK', week: '2026-12-14' })).toMatch(/^Week of /);
  });
});

function day(over: Partial<AttendanceTimesheet['days'][number]> = {}) {
  return {
    date: '2026-12-14',
    derivation: { state: 'FULL' as const, current: true, recomputePending: false },
    totals: {
      netUniqueMs: 8 * H,
      uniqueScheduledMs: 8 * H,
      physicalMs: 8 * H,
      unscheduledMs: 0,
      presence: { expected: 0, confirmed: 0, flagged: 0 },
    },
    coveredSessionMs: null,
    assignments: [],
    exceptions: { open: 0, blocking: 0 },
    ...over,
  };
}

function sheet(over: Partial<AttendanceTimesheet> = {}): AttendanceTimesheet {
  return {
    personId: P,
    from: '2026-12-14',
    to: '2026-12-20',
    period: 'WEEK',
    visibility: 'FULL',
    days: [day()],
    totals: {
      netUniqueMs: 8 * H,
      uniqueScheduledMs: 8 * H,
      physicalMs: 8 * H,
      daysWithoutTotals: 0,
    },
    coveredSessionMs: null,
    assignments: [],
    ...over,
  };
}

describe('timesheets', () => {
  it('always says the figures are not approved and not payroll figures', () => {
    const s = timesheetSummary(sheet());
    expect(s.incomplete).toBe(false);
    expect(s.figures.map((f) => f.value)).toEqual(['8 h', '8 h', '8 h']);
    expect(s.notes.at(-1)).toMatch(/not approved figures and not payroll figures/);
  });

  it('names days without figures and non-final days instead of treating them as zero', () => {
    const s = timesheetSummary(
      sheet({
        days: [
          day(),
          day({
            date: '2026-12-15',
            derivation: { state: 'NONE', current: false, recomputePending: false },
            totals: null,
          }),
          day({
            date: '2026-12-16',
            derivation: { state: 'PROVISIONAL', current: true, recomputePending: false },
          }),
          day({
            date: '2026-12-17',
            derivation: { state: 'UNDERIVABLE', current: false, recomputePending: false },
            totals: null,
          }),
        ],
        totals: {
          netUniqueMs: 16 * H,
          uniqueScheduledMs: 16 * H,
          physicalMs: 20 * H,
          daysWithoutTotals: 2,
        },
      }),
    );
    expect(s.incomplete).toBe(true);
    expect(s.notes.join(' ')).toMatch(/2 days have no calculated figures and are not included/);
    expect(s.notes.join(' ')).toMatch(/1 day is not final/);
    expect(s.notes.join(' ')).toMatch(/1 day could not be calculated/);
  });

  it('shows only covered time for a CLIPPED timesheet, with no Person totals', () => {
    const s = timesheetSummary(
      sheet({ visibility: 'CLIPPED', totals: null, coveredSessionMs: 3 * H }),
    );
    expect(s.figures).toEqual([{ term: 'Clocked within your duties', value: '3 h' }]);
    expect(s.notes[0]).toMatch(/Limited view/);
    expect(dayFigures(day({ totals: null, coveredSessionMs: null }), 'CLIPPED')).toEqual([
      { term: 'Clocked within your duties', value: 'Not calculated' },
    ]);
  });

  it('treats recalculating, provisional and clocked-only days as not final', () => {
    const d = (state: 'FULL' | 'PROVISIONAL' | 'PHYSICAL_ONLY' | 'NONE', pending = false) =>
      dayNotFinal({ derivation: { state, current: state === 'FULL', recomputePending: pending } });
    expect([d('FULL'), d('FULL', true), d('PROVISIONAL'), d('PHYSICAL_ONLY'), d('NONE')]).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
  });

  it('notes assignment days without values', () => {
    const a = {
      assignmentId: A,
      programId: null,
      attributedMs: H,
      attributedScheduledMs: H,
      presenceConfirmed: 0,
      daysWithoutValues: 0,
    };
    expect(assignmentPeriodNote(a)).toBeNull();
    expect(assignmentPeriodNote({ ...a, daysWithoutValues: 3 })).toMatch(
      /3 days have no calculated/,
    );
  });
});

describe('program timesheets navigation', () => {
  const perms = (scopes: string[]) =>
    new PermissionSet({ permissions: [{ key: 'attendance.read', scopes }] } as never);
  it('is offered to organization and program readers, not to supervisors or SELF', () => {
    expect(programTimesheetsVisible(perms(['ORGANIZATION']))).toBe(true);
    expect(programTimesheetsVisible(perms(['PROGRAM']))).toBe(true);
    expect(programTimesheetsVisible(perms(['ASSIGNED_PEOPLE']))).toBe(false);
    expect(programTimesheetsVisible(perms(['SELF']))).toBe(false);
  });
});
