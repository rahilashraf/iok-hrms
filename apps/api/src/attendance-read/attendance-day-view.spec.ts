import { attendanceDayViewSchema } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  type AllocationRow,
  buildDayView,
  type DayFacts,
  type DayRow,
  type ExceptionRow,
  type PairFacts,
  pairKey,
} from './attendance-day-view.js';

/**
 * Batch 4.5B-2: the pure day-view builder (no database). Each privacy rule has its own negative
 * case; the integration suite covers authorization and the snapshot.
 */
const D = '2027-03-10';
const PREV = '2027-03-09';
const H = 3_600_000;
const t0 = Date.parse('2027-03-10T13:00:00.000Z');
const PERSON = '00000000-0000-4000-8000-000000000001';
const A_SCHOOL = '00000000-0000-4000-8000-0000000000a1';
const A_HIFDH = '00000000-0000-4000-8000-0000000000a2';
const P_SCHOOL = '00000000-0000-4000-8000-0000000000b1';
const P_HIFDH = '00000000-0000-4000-8000-0000000000b2';
const P_OTHER = '00000000-0000-4000-8000-0000000000b3';
const S1 = '00000000-0000-4000-8000-0000000000c1';
const OCC1 = '00000000-0000-4000-8000-0000000000d1';
const OCC2 = '00000000-0000-4000-8000-0000000000d2';
const AUTH = '00000000-0000-4000-8000-0000000000e1';

const fullDay: DayRow = {
  state: 'FULL',
  version: 1,
  derivedAt: new Date(t0 + 10 * H),
  underivableCode: null,
  hash: Buffer.alloc(32, 7),
  sessionCount: 1,
  closedSessionCount: 1,
  physicalMinutes: 480,
  openSession: false,
  unresolvedSession: false,
  physicalMs: 8 * H,
  netUniqueMs: 8 * H - 1_800_000,
  uniqueScheduledMs: 7 * H,
  unscheduledMs: H,
  ambiguousMs: 0,
  breakPaidMs: 0,
  breakUnpaidMs: 1_800_000,
  breakMixedMs: 0,
  breakUnclassifiedMs: 0,
  presenceExpected: 2,
  presenceConfirmed: 1,
  presenceFlagged: 1,
};

const piece = (
  start: number,
  end: number,
  assignmentId: string | null,
  programId: string | null,
  extra: Partial<AllocationRow> = {},
): AllocationRow => ({
  ownerDate: D,
  localDate: D,
  sessionId: S1,
  start,
  end,
  role: assignmentId === null ? 'UNSCHEDULED' : 'ORIGINAL',
  assignmentId,
  programId,
  occurrenceId: assignmentId === null ? null : OCC1,
  netMs: end - start,
  paidBreakMs: 0,
  unpaidBreakMs: 0,
  unclassifiedBreakMs: 0,
  overlapStatus: 'NONE',
  overlapAuthorizationIds: [],
  ambiguous: false,
  ...extra,
});

const pair = (p: Partial<PairFacts> = {}): PairFacts => ({
  valid: true,
  byProgram: false,
  bySupervision: false,
  reliableProgram: null,
  ...p,
});

/** School 13–20 (covered by the reader), Hifdh 18–20 (not), unscheduled 20–21. */
function facts(overrides: Partial<DayFacts> = {}): DayFacts {
  const base = baseFacts(overrides);
  // By default the only owner day is the date itself, in its stored state.
  return {
    ...base,
    ownerDayStates:
      overrides.ownerDayStates ?? new Map(base.day ? [[base.date, base.day.state] as const] : []),
    crossingSessions: overrides.crossingSessions ?? [],
    // By default the partner pieces are the loaded pieces themselves.
    partnerPieces: overrides.partnerPieces ?? base.allocations,
  };
}

function baseFacts(overrides: Partial<DayFacts>): DayFacts {
  return {
    personId: PERSON,
    date: D,
    today: '2027-03-20',
    visibility: 'CLIPPED',
    protectedPerson: false,
    day: fullDay,
    assignmentDays: [
      {
        assignmentId: A_SCHOOL,
        state: 'FULL',
        hash: Buffer.alloc(32, 1),
        attributedMs: 7 * H,
        attributedScheduledMs: 7 * H,
        paidBreakMs: 0,
        unpaidBreakMs: 0,
        presenceExpected: 0,
        presenceConfirmed: 0,
        presenceFlagged: 0,
      },
      {
        assignmentId: A_HIFDH,
        state: 'FULL',
        hash: Buffer.alloc(32, 2),
        attributedMs: 2 * H,
        attributedScheduledMs: 2 * H,
        paidBreakMs: 0,
        unpaidBreakMs: 0,
        presenceExpected: 0,
        presenceConfirmed: 0,
        presenceFlagged: 0,
      },
    ],
    allocations: [
      piece(t0, t0 + 7 * H, A_SCHOOL, P_SCHOOL, {
        overlapStatus: 'AUTHORIZED',
        overlapAuthorizationIds: [AUTH],
      }),
      piece(t0 + 5 * H, t0 + 7 * H, A_HIFDH, P_HIFDH, {
        occurrenceId: OCC2,
        overlapStatus: 'AUTHORIZED',
        overlapAuthorizationIds: [AUTH],
      }),
      piece(t0 + 7 * H, t0 + 8 * H, null, null),
    ],
    sessions: [
      {
        id: S1,
        ownerDate: D,
        start: t0,
        end: t0 + 8 * H,
        status: 'CLOSED',
        breaks: [{ start: t0 + 3 * H, end: t0 + 3 * H + 1_800_000 }],
      },
    ],
    exceptions: [],
    presence: [],
    pending: { pending: false, retrying: false },
    pairs: new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ reliableProgram: P_HIFDH })],
    ]),
    readerPrograms: [P_SCHOOL],
    authorizations: new Map([[AUTH, { a: A_SCHOOL, b: A_HIFDH }]]),
    ownerDayStates: new Map(),
    crossingSessions: [],
    partnerPieces: [],
    ...overrides,
  };
}

const view = (o: Partial<DayFacts> = {}) => attendanceDayViewSchema.parse(buildDayView(facts(o)));

describe('attendance day view (Batch 4.5B-2)', () => {
  it('FULL: Person-level totals, hash, every piece, every session; no clipping', () => {
    const v = view({ visibility: 'FULL' });
    expect(v.totals?.physicalMs).toBe(8 * H);
    expect(v.totals?.presence).toEqual({ expected: 2, confirmed: 1, flagged: 1 });
    expect(v.derivation.personDayHash).toBe('07'.repeat(32));
    expect(v.allocations.map((a) => a.role)).toEqual(['ORIGINAL', 'ORIGINAL', 'UNSCHEDULED']);
    expect(v.sessions).toHaveLength(1);
    expect(v.coveredSessionMs).toBeNull();
    expect(v.otherAssignmentsMs).toBeNull();
  });

  it('CLIPPED never carries Person-level totals, the Person hash, the code, or unscheduled pieces', () => {
    const v = view();
    expect(v.totals).toBeNull();
    expect(v.physical).toBeNull();
    expect(v.derivation.personDayHash).toBeNull();
    expect(v.derivation.underivableCode).toBeNull();
    expect(v.allocations.map((a) => a.assignmentId)).toEqual([A_SCHOOL]);
    expect(v.assignments.map((a) => a.assignmentId)).toEqual([A_SCHOOL]);
  });

  it('CLIPPED: overlap authorization ids only when both sides are covered', () => {
    expect(view().allocations[0]?.overlapAuthorizationIds).toEqual([]);
    const both = view({
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
      ]),
    });
    expect(
      both.allocations.filter((a) => a.assignmentId === A_SCHOOL)[0]?.overlapAuthorizationIds,
    ).toEqual([AUTH]);
  });

  it('L3: CLIPPED shows a program id only within the reader’s PROGRAM grants; FULL unchanged', () => {
    const supervisionOnly = view({
      readerPrograms: [],
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ bySupervision: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ reliableProgram: P_HIFDH })],
      ]),
    });
    expect(supervisionOnly.assignments.map((a) => [a.assignmentId, a.programId])).toEqual([
      [A_SCHOOL, null],
    ]);
    expect(supervisionOnly.allocations.map((a) => a.assignmentId)).toEqual([A_SCHOOL]);
    expect(supervisionOnly.coveredSessionMs).toBe(7 * H);
    expect(view().assignments.map((a) => a.programId)).toEqual([P_SCHOOL]);
    expect(view({ visibility: 'FULL' }).assignments.map((a) => a.programId)).toEqual([
      P_SCHOOL,
      P_HIFDH,
    ]);
  });

  it('L3: CLIPPED overlap status only when every overlapped assignment is covered; never a substitute value', () => {
    // School is covered, Hifdh (which it overlaps, authorized) is not: withheld.
    const one = view();
    expect(one.allocations.map((a) => [a.assignmentId, a.overlapStatus])).toEqual([
      [A_SCHOOL, null],
    ]);
    // Both covered: disclosed.
    const both = view({
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
      ]),
    });
    expect(both.allocations.map((a) => a.overlapStatus)).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    // UNAUTHORIZED with an uncovered partner: withheld, not NONE.
    const unauthorized = view({
      allocations: [
        piece(t0, t0 + 7 * H, A_SCHOOL, P_SCHOOL, { overlapStatus: 'UNAUTHORIZED' }),
        piece(t0 + 5 * H, t0 + 7 * H, A_HIFDH, P_HIFDH, {
          occurrenceId: OCC2,
          overlapStatus: 'UNAUTHORIZED',
        }),
      ],
    });
    expect(unauthorized.allocations[0]?.overlapStatus).toBeNull();
    // Review M1: the loaded partner (Hifdh) is covered, but an unloaded partner from the
    // previous local date (a third assignment) is not: withheld.
    const A_X = '00000000-0000-4000-8000-0000000000a9';
    const school = piece(t0, t0 + H, A_SCHOOL, P_SCHOOL, { overlapStatus: 'UNAUTHORIZED' });
    const hifdh = piece(t0, t0 + H, A_HIFDH, P_HIFDH, {
      occurrenceId: OCC2,
      overlapStatus: 'UNAUTHORIZED',
    });
    const bothCovered = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
    ]);
    const viaPrev = view({
      allocations: [school, hifdh],
      pairs: bothCovered,
      partnerPieces: [
        school,
        hifdh,
        piece(t0 - H, t0 + H, A_X, P_OTHER, {
          occurrenceId: '00000000-0000-4000-8000-0000000000d9',
          localDate: PREV,
        }),
      ],
    });
    expect(viaPrev.allocations.map((a) => a.overlapStatus)).toEqual([null, null]);
    // Without the unloaded partner, both covered: disclosed.
    expect(
      view({ allocations: [school, hifdh], pairs: bothCovered }).allocations.map(
        (a) => a.overlapStatus,
      ),
    ).toEqual(['UNAUTHORIZED', 'UNAUTHORIZED']);
    // A status with no visible partner at all is withheld (fail closed).
    const orphan = view({
      allocations: [piece(t0, t0 + H, A_SCHOOL, P_SCHOOL, { overlapStatus: 'UNAUTHORIZED' })],
    });
    expect(orphan.allocations[0]?.overlapStatus).toBeNull();
    // Split pieces of one duty around an uncovered overlap are merged: no boundary reveals it.
    const split = view({
      allocations: [
        piece(t0, t0 + 2 * H, A_SCHOOL, P_SCHOOL),
        piece(t0 + 2 * H, t0 + 4 * H, A_SCHOOL, P_SCHOOL, {
          overlapStatus: 'AUTHORIZED',
          overlapAuthorizationIds: [AUTH],
          unpaidBreakMs: 600_000,
        }),
        piece(t0 + 4 * H, t0 + 7 * H, A_SCHOOL, P_SCHOOL),
        piece(t0 + 2 * H, t0 + 4 * H, A_HIFDH, P_HIFDH, {
          occurrenceId: OCC2,
          overlapStatus: 'AUTHORIZED',
          overlapAuthorizationIds: [AUTH],
        }),
      ],
    });
    expect(split.allocations).toHaveLength(1);
    expect(split.allocations[0]).toMatchObject({
      assignmentId: A_SCHOOL,
      startAt: new Date(t0).toISOString(),
      endAt: new Date(t0 + 7 * H).toISOString(),
      netMs: 7 * H,
      unpaidBreakMs: 600_000,
      overlapStatus: null,
      overlapAuthorizationIds: [],
    });
    expect(split.coveredSessionMs).toBe(7 * H);
    // When the overlapped assignment is covered too, nothing is merged or withheld.
    const open = view({
      allocations: [
        piece(t0, t0 + 2 * H, A_SCHOOL, P_SCHOOL),
        piece(t0 + 2 * H, t0 + 4 * H, A_SCHOOL, P_SCHOOL, {
          overlapStatus: 'AUTHORIZED',
          overlapAuthorizationIds: [AUTH],
        }),
        piece(t0 + 2 * H, t0 + 4 * H, A_HIFDH, P_HIFDH, {
          occurrenceId: OCC2,
          overlapStatus: 'AUTHORIZED',
          overlapAuthorizationIds: [AUTH],
        }),
      ],
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
      ]),
    });
    expect(open.allocations.map((x) => x.overlapStatus)).toEqual([
      'NONE',
      'AUTHORIZED',
      'AUTHORIZED',
    ]);
    // NONE reveals nothing and stays; FULL always shows the status.
    const none = view({ allocations: [piece(t0, t0 + H, A_SCHOOL, P_SCHOOL)] });
    expect(none.allocations[0]?.overlapStatus).toBe('NONE');
    expect(view({ visibility: 'FULL' }).allocations.map((a) => a.overlapStatus)).toEqual([
      'AUTHORIZED',
      'AUTHORIZED',
      'NONE',
    ]);
  });

  it('coveredSessionMs is the union of covered pieces (overlapping covered assignments counted once)', () => {
    const v = view({
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ byProgram: true, reliableProgram: P_HIFDH })],
      ]),
      readerPrograms: [P_SCHOOL, P_HIFDH],
    });
    // 13–20 and 18–20: 7 h, not 9 h.
    expect(v.coveredSessionMs).toBe(7 * H);
  });

  it('otherAssignmentsMs: the non-covered scheduled time outside covered time, unscheduled excluded', () => {
    // Hifdh 18–20 lies inside School 13–20: nothing outside covered time.
    expect(view().otherAssignmentsMs).toBe(0);
    const separate = view({
      allocations: [
        piece(t0, t0 + 3 * H, A_SCHOOL, P_SCHOOL),
        piece(t0 + 4 * H, t0 + 6 * H, A_HIFDH, P_HIFDH, { occurrenceId: OCC2 }),
        piece(t0 + 5 * H, t0 + 7 * H, A_HIFDH, P_HIFDH, { occurrenceId: OCC2 }),
        piece(t0 + 7 * H, t0 + 8 * H, null, null),
      ],
    });
    // Union 17–20 (3 h), never 4 h; the unscheduled hour is not included.
    expect(separate.otherAssignmentsMs).toBe(3 * H);
  });

  it('otherAssignmentsMs is null unless the day is completed', () => {
    expect(view({ pending: { pending: true, retrying: false } }).otherAssignmentsMs).toBeNull();
    expect(view({ today: D }).otherAssignmentsMs).toBeNull();
    expect(view({ day: { ...fullDay, state: 'PROVISIONAL' } }).otherAssignmentsMs).toBeNull();
    // Even with no piece of its own to reveal the state (the date's own state is checked).
    expect(
      view({ day: { ...fullDay, state: 'PROVISIONAL' }, allocations: [] }).otherAssignmentsMs,
    ).toBeNull();
    expect(view({ allocations: [] }).otherAssignmentsMs).toBe(0);
  });

  it('otherAssignmentsMs is null for an age-protected Person', () => {
    expect(view({ protectedPerson: true }).otherAssignmentsMs).toBeNull();
  });

  it('otherAssignmentsMs is null (never partial) when any non-covered piece is unreliably attributed', () => {
    const unknown = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ reliableProgram: null })], // transfer day / unknown context
    ]);
    expect(view({ pairs: unknown }).otherAssignmentsMs).toBeNull();
    const cancelled = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ valid: false, reliableProgram: P_HIFDH })],
    ]);
    expect(view({ pairs: cancelled }).otherAssignmentsMs).toBeNull();
    const mismatched = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ reliableProgram: P_OTHER })], // frozen program differs
    ]);
    expect(view({ pairs: mismatched }).otherAssignmentsMs).toBeNull();
  });

  it('a PROGRAM route requires the frozen program to be the reliable one and the reader’s', () => {
    const v = view({
      allocations: [piece(t0, t0 + 2 * H, A_SCHOOL, P_OTHER)],
    });
    expect(v.allocations).toEqual([]);
    expect(v.coveredSessionMs).toBe(0);
  });

  it('CLIPPED sessions and breaks are clipped to covered pieces; open sessions are never shown', () => {
    const v = view({
      sessions: [
        {
          id: S1,
          ownerDate: D,
          start: t0 - H,
          end: t0 + 8 * H,
          status: 'CLOSED',
          breaks: [{ start: t0 - H, end: t0 + H }],
        },
        { id: OCC1, ownerDate: D, start: t0 + 9 * H, end: null, status: 'OPEN', breaks: [] },
      ],
    });
    expect(v.sessions).toEqual([
      {
        ownerDate: D,
        startAt: new Date(t0).toISOString(),
        endAt: new Date(t0 + 7 * H).toISOString(),
        status: 'CLOSED',
        breaks: [{ startAt: new Date(t0).toISOString(), endAt: new Date(t0 + H).toISOString() }],
      },
    ]);
  });

  it('exceptions: Q12/OD-4 — hidden types, own-side overlap clipped without the count, minimal session-linked', () => {
    const ex = (e: Partial<ExceptionRow>): ExceptionRow => ({
      type: 'LATE_START',
      severity: 'REVIEW',
      status: 'OPEN',
      localDate: D,
      ownerProgramId: null,
      derivationOwnerDate: null,
      sessionId: null,
      occurrenceId: null,
      assignmentId: null,
      start: null,
      end: null,
      ...e,
    });
    const v = view({
      exceptions: [
        ex({ type: 'UNSCHEDULED_ATTENDANCE', start: t0 + 7 * H, end: t0 + 8 * H, sessionId: S1 }),
        ex({ type: 'AMBIGUOUS_ALLOCATION', sessionId: S1 }),
        ex({ type: 'NETWORK_UNEXPECTED', sessionId: S1 }),
        ex({ type: 'UNSCHEDULED_PRESENCE' }),
        ex({
          type: 'UNAUTHORIZED_OVERLAP',
          severity: 'BLOCKS_APPROVAL',
          ownerProgramId: P_SCHOOL,
          occurrenceId: OCC1,
          assignmentId: A_SCHOOL,
          start: t0 + 6 * H,
          end: t0 + 9 * H,
        }),
        ex({
          type: 'UNAUTHORIZED_OVERLAP',
          severity: 'BLOCKS_APPROVAL',
          ownerProgramId: P_HIFDH,
          occurrenceId: OCC2,
          assignmentId: A_HIFDH,
          start: t0 + 5 * H,
          end: t0 + 7 * H,
        }),
        ex({ type: 'LONG_SESSION', sessionId: S1 }),
      ],
    });
    // School's overlap exception is hidden: the Hifdh piece it overlaps is not covered (L3).
    expect(v.exceptions).toEqual([
      {
        type: 'LONG_SESSION',
        severity: 'REVIEW',
        status: 'OPEN',
        startAt: null,
        endAt: null,
        occurrenceId: null,
      },
    ]);
  });

  it('L3: an overlap exception is shown (own side, clipped) only when every overlapped assignment is covered', () => {
    const overlap: ExceptionRow = {
      type: 'UNAUTHORIZED_OVERLAP',
      severity: 'BLOCKS_APPROVAL',
      status: 'OPEN',
      localDate: D,
      ownerProgramId: P_SCHOOL,
      derivationOwnerDate: null,
      sessionId: null,
      occurrenceId: OCC1,
      assignmentId: A_SCHOOL,
      start: t0 + 5 * H,
      end: t0 + 7 * H,
    };
    const covered = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
    ]);
    expect(view({ exceptions: [overlap] }).exceptions).toEqual([]);
    expect(view({ exceptions: [overlap], pairs: covered }).exceptions).toEqual([
      {
        type: 'UNAUTHORIZED_OVERLAP',
        severity: 'BLOCKS_APPROVAL',
        status: 'OPEN',
        startAt: new Date(t0 + 5 * H).toISOString(),
        endAt: new Date(t0 + 7 * H).toISOString(),
        occurrenceId: OCC1,
      },
    ]);
    // A partner from another date (loaded only as a partner piece) that is not covered hides it.
    const prevPartner = piece(t0 + 5 * H, t0 + 6 * H, A_HIFDH, P_HIFDH, {
      occurrenceId: OCC2,
      localDate: PREV,
    });
    expect(
      view({
        exceptions: [overlap],
        pairs: covered,
        partnerPieces: [...facts().allocations, prevPartner],
      }).exceptions,
    ).toEqual([]);
    // No visible partner at all: hidden (fail closed).
    expect(view({ exceptions: [overlap], pairs: covered, partnerPieces: [] }).exceptions).toEqual(
      [],
    );
  });

  it('OD-7: stale earlier-derivation exceptions are hidden when the day is no longer derived', () => {
    const stale: ExceptionRow = {
      type: 'UNSCHEDULED_ATTENDANCE',
      severity: 'REVIEW',
      status: 'OPEN',
      localDate: D,
      ownerProgramId: null,
      derivationOwnerDate: D,
      sessionId: S1,
      occurrenceId: null,
      assignmentId: null,
      start: t0,
      end: t0 + H,
    };
    const underivable: DayRow = {
      ...fullDay,
      state: 'UNDERIVABLE',
      underivableCode: 'POLICY_UNRESOLVED',
      hash: null,
    };
    expect(view({ visibility: 'FULL', day: underivable, exceptions: [stale] }).exceptions).toEqual(
      [],
    );
    expect(view({ visibility: 'FULL', exceptions: [stale] }).exceptions).toHaveLength(1);
  });

  it('OD-7 across days: staleness follows the exception’s own owner day, not the requested date', () => {
    const fromPrev: ExceptionRow = {
      type: 'UNSCHEDULED_ATTENDANCE',
      severity: 'REVIEW',
      status: 'OPEN',
      localDate: D,
      ownerProgramId: null,
      derivationOwnerDate: PREV,
      sessionId: S1,
      occurrenceId: null,
      assignmentId: null,
      start: t0,
      end: t0 + H,
    };
    // D is FULL, the earlier owner day is UNDERIVABLE: hidden.
    const prevUnderivable = new Map([
      [D, 'FULL' as const],
      [PREV, 'UNDERIVABLE' as const],
    ]);
    expect(
      view({ visibility: 'FULL', exceptions: [fromPrev], ownerDayStates: prevUnderivable })
        .exceptions,
    ).toEqual([]);
    // No row for the owner day: hidden (never shown on an unknown derivation).
    expect(
      view({ visibility: 'FULL', exceptions: [fromPrev], ownerDayStates: new Map([[D, 'FULL']]) })
        .exceptions,
    ).toEqual([]);
    const prevFull = new Map([
      [D, 'FULL' as const],
      [PREV, 'FULL' as const],
    ]);
    expect(
      view({ visibility: 'FULL', exceptions: [fromPrev], ownerDayStates: prevFull }).exceptions,
    ).toHaveLength(1);
    // The reverse: D UNDERIVABLE does not hide an exception owned by a FULL earlier day.
    const underivable: DayRow = { ...fullDay, state: 'UNDERIVABLE', hash: null };
    expect(
      view({
        visibility: 'FULL',
        day: underivable,
        exceptions: [fromPrev],
        ownerDayStates: new Map([
          [D, 'UNDERIVABLE'],
          [PREV, 'FULL'],
        ]),
      }).exceptions,
    ).toHaveLength(1);
  });

  it('otherAssignmentsMs is null (never partial) when an earlier owner day reaching into the date is incomplete', () => {
    expect(view().otherAssignmentsMs).toBe(0);
    const crossing = [{ ownerDate: PREV, closed: true }];
    for (const state of ['UNDERIVABLE', 'PROVISIONAL', 'PHYSICAL_ONLY'] as const) {
      expect(
        view({
          crossingSessions: crossing,
          ownerDayStates: new Map([
            [D, 'FULL'],
            [PREV, state],
          ]),
        }).otherAssignmentsMs,
      ).toBeNull();
    }
    // No stored row for the earlier owner day.
    expect(view({ crossingSessions: crossing }).otherAssignmentsMs).toBeNull();
    // An unclosed session reaching into the date.
    expect(
      view({
        crossingSessions: [{ ownerDate: PREV, closed: false }],
        ownerDayStates: new Map([
          [D, 'FULL'],
          [PREV, 'FULL'],
        ]),
      }).otherAssignmentsMs,
    ).toBeNull();
    // A piece counting for the date from an owner day not known to be FULL (defensive).
    expect(
      view({
        allocations: [
          piece(t0 - 2 * H, t0, A_SCHOOL, P_SCHOOL, { ownerDate: PREV }),
          piece(t0, t0 + 7 * H, A_SCHOOL, P_SCHOOL),
        ],
      }).otherAssignmentsMs,
    ).toBeNull();
    // Complete earlier owner day: the figure is shown.
    expect(
      view({
        crossingSessions: crossing,
        ownerDayStates: new Map([
          [D, 'FULL'],
          [PREV, 'FULL'],
        ]),
      }).otherAssignmentsMs,
    ).toBe(0);
  });

  it('FULL lists only the sessions owned by the date (others serve clipping only)', () => {
    const v = view({
      visibility: 'FULL',
      sessions: [
        {
          id: '00000000-0000-4000-8000-0000000000c2',
          ownerDate: PREV,
          start: t0 - 10 * H,
          end: t0 - 8 * H,
          status: 'CLOSED',
          breaks: [],
        },
        { id: S1, ownerDate: D, start: t0, end: t0 + 8 * H, status: 'CLOSED', breaks: [] },
      ],
    });
    expect(v.sessions.map((x) => x.ownerDate)).toEqual([D]);
  });

  it('a clipped overlap interval is shown only as one contiguous fragment of its own covered pieces', () => {
    const overlap: ExceptionRow = {
      type: 'UNAUTHORIZED_OVERLAP',
      severity: 'BLOCKS_APPROVAL',
      status: 'OPEN',
      localDate: D,
      ownerProgramId: P_SCHOOL,
      derivationOwnerDate: null,
      sessionId: null,
      occurrenceId: OCC1,
      assignmentId: A_SCHOOL,
      start: t0,
      end: t0 + 6 * H,
    };
    // Two covered school fragments with an uncovered gap: no interval (a span would include it).
    // The overlapped Hifdh piece is covered (supervision), so the exception itself is shown.
    const hifdhCovered = new Map([
      [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
      [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
    ]);
    const split = view({
      allocations: [
        piece(t0, t0 + H, A_SCHOOL, P_SCHOOL),
        piece(t0 + 3 * H, t0 + 4 * H, A_SCHOOL, P_SCHOOL),
      ],
      partnerPieces: [piece(t0, t0 + 6 * H, A_HIFDH, P_HIFDH, { occurrenceId: OCC2 })],
      pairs: hifdhCovered,
      exceptions: [overlap],
    });
    expect(split.exceptions).toEqual([
      {
        type: 'UNAUTHORIZED_OVERLAP',
        severity: 'BLOCKS_APPROVAL',
        status: 'OPEN',
        startAt: null,
        endAt: null,
        occurrenceId: OCC1,
      },
    ]);
    // Another covered assignment's piece does not extend the interval.
    const other = view({
      allocations: [
        piece(t0, t0 + H, A_SCHOOL, P_SCHOOL),
        piece(t0 + H, t0 + 3 * H, A_HIFDH, P_HIFDH, { occurrenceId: OCC2 }),
      ],
      pairs: new Map([
        [pairKey(A_SCHOOL, D), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, D), pair({ bySupervision: true, reliableProgram: P_HIFDH })],
      ]),
      exceptions: [overlap],
    });
    expect(other.exceptions[0]).toMatchObject({
      startAt: new Date(t0).toISOString(),
      endAt: new Date(t0 + H).toISOString(),
    });
  });

  it('pending: stored values shown but never current; no aggregate', () => {
    const v = view({ visibility: 'FULL', pending: { pending: true, retrying: true } });
    expect(v.derivation).toMatchObject({
      state: 'FULL',
      recomputePending: true,
      retrying: true,
      current: false,
    });
    expect(v.totals?.physicalMs).toBe(8 * H);
    expect(view().derivation.current).toBe(true);
  });

  it('no stored day: state NONE, every value null, never zero', () => {
    const v = view({
      visibility: 'FULL',
      day: null,
      allocations: [],
      assignmentDays: [],
      sessions: [],
    });
    expect(v.derivation).toMatchObject({ state: 'NONE', version: null, current: false });
    expect([v.totals, v.physical, v.coveredSessionMs]).toEqual([null, null, null]);
  });

  it('FLAGGED presence is never counted as CONFIRMED; CLIPPED shows covered occurrences only', () => {
    const v = view({
      presence: [
        {
          occurrenceId: OCC1,
          assignmentId: A_SCHOOL,
          ownerProgramId: P_SCHOOL,
          localDate: D,
          status: 'FLAGGED',
          flagReason: 'OUTSIDE_WINDOW',
          confirmedAt: new Date(t0),
        },
        {
          occurrenceId: OCC2,
          assignmentId: A_HIFDH,
          ownerProgramId: P_HIFDH,
          localDate: D,
          status: 'CONFIRMED',
          flagReason: null,
          confirmedAt: new Date(t0),
        },
        {
          occurrenceId: null,
          assignmentId: null,
          ownerProgramId: null,
          localDate: D,
          status: 'FLAGGED',
          flagReason: 'UNSCHEDULED',
          confirmedAt: new Date(t0),
        },
      ],
    });
    expect(v.presence.map((p) => [p.occurrenceId, p.status])).toEqual([[OCC1, 'FLAGGED']]);
  });

  it('overnight: pieces carry owner and local dates; coverage is judged on the piece date', () => {
    const v = view({
      allocations: [
        piece(t0 - 10 * H, t0 - 8 * H, A_SCHOOL, P_SCHOOL, { ownerDate: PREV, localDate: D }),
        piece(t0, t0 + H, A_SCHOOL, P_SCHOOL, { localDate: '2027-03-11' }),
      ],
    });
    expect(v.allocations.map((a) => [a.ownerDate, a.localDate])).toEqual([[PREV, D]]);
    expect(v.coveredSessionMs).toBe(2 * H);
  });

  it('DST fall-back (America/Toronto, 2027-11-07): instants, not wall clock; the repeated hour counts once', () => {
    const DST = '2027-11-07';
    const at = (wall: string, offset: string) => Date.parse(`${DST}T${wall}:00${offset}`);
    const s0 = at('00:00', '-04:00');
    const s1 = at('03:00', '-05:00'); // four elapsed hours, three on the wall clock
    const day = (p: Partial<AllocationRow>) => ({ ownerDate: DST, localDate: DST, ...p });
    const v = view({
      date: DST,
      today: '2027-11-20',
      allocations: [
        // 00:30 EDT → 01:30 EST: two hours through the repeated hour, covered.
        piece(at('00:30', '-04:00'), at('01:30', '-05:00'), A_SCHOOL, P_SCHOOL, day({})),
        // 02:00 EST → 03:00 EST: one hour, another program (reliably attributed).
        piece(at('02:00', '-05:00'), s1, A_HIFDH, P_HIFDH, day({ occurrenceId: OCC2 })),
      ],
      sessions: [
        {
          id: S1,
          ownerDate: DST,
          start: s0,
          end: s1,
          status: 'CLOSED',
          breaks: [{ start: at('01:15', '-04:00'), end: at('01:15', '-05:00') }],
        },
      ],
      pairs: new Map([
        [pairKey(A_SCHOOL, DST), pair({ byProgram: true, reliableProgram: P_SCHOOL })],
        [pairKey(A_HIFDH, DST), pair({ reliableProgram: P_HIFDH })],
      ]),
    });
    expect(v.coveredSessionMs).toBe(2 * H);
    expect(v.otherAssignmentsMs).toBe(H);
    expect(v.sessions).toEqual([
      {
        ownerDate: DST,
        startAt: '2027-11-07T04:30:00.000Z',
        endAt: '2027-11-07T06:30:00.000Z',
        status: 'CLOSED',
        breaks: [{ startAt: '2027-11-07T05:15:00.000Z', endAt: '2027-11-07T06:15:00.000Z' }],
      },
    ]);
  });
});
