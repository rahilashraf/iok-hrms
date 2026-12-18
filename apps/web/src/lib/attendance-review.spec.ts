import type {
  AttendanceCorrectionRequest,
  AttendanceDayView,
  AttendanceEventItem,
} from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api-client';
import {
  acceptability,
  actorLabel,
  allocationBlocker,
  allocationCandidates,
  ATTENDANCE_EVIDENCE_ROUTES,
  buildEventCorrection,
  buildManualEvent,
  evidenceChains,
  isStale,
  proposalSummary,
  rangeProblem,
  reasonProblem,
  recentRange,
  torontoInstant,
  torontoParts,
} from './attendance-review';

const P = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const err = (code: string) => new ApiError(409, code, 'changed', [], null, null);

function request(patch: Partial<AttendanceCorrectionRequest>): AttendanceCorrectionRequest {
  return {
    id: uuid(1),
    personId: P,
    localDate: '2026-12-10',
    kind: 'WRONG_TIME',
    proposed: { eventId: uuid(2), correctedOccurredAt: '2026-12-10T09:00:00-05:00' },
    reason: 'Kiosk was slow',
    status: 'SUBMITTED',
    version: 1,
    submittedAt: '2026-12-10T15:00:00-05:00',
    withdrawnAt: null,
    decidedAt: null,
    decisionReason: null,
    decidedByUserId: null,
    ...patch,
  };
}

function event(patch: Partial<AttendanceEventItem>): AttendanceEventItem {
  return {
    id: uuid(10),
    rootEventId: uuid(10),
    type: 'CLOCK_IN',
    source: 'KIOSK',
    occurredAt: '2026-12-10T13:00:00Z',
    receivedAt: '2026-12-10T13:00:01Z',
    localDate: '2026-12-10',
    actorUserId: null,
    reason: null,
    supersedesEventId: null,
    correctedOccurredAt: null,
    voidScope: null,
    effective: null,
    ...patch,
  };
}

function dayView(patch: Record<string, unknown>): AttendanceDayView {
  return {
    personId: P,
    date: '2026-12-10',
    visibility: 'FULL',
    derivation: {
      state: 'FULL',
      version: 3,
      derivedAt: '2026-12-11T05:00:00Z',
      recomputePending: false,
      retrying: false,
      current: true,
      underivableCode: null,
      personDayHash: 'a'.repeat(64),
    },
    allocations: [],
    assignments: [],
    ...patch,
  } as unknown as AttendanceDayView;
}

function piece(patch: Record<string, unknown>) {
  return {
    ownerDate: '2026-12-10',
    localDate: '2026-12-10',
    startAt: '2026-12-10T14:00:00Z',
    endAt: '2026-12-10T15:00:00Z',
    role: 'ORIGINAL',
    assignmentId: uuid(50),
    occurrenceId: null,
    netMs: 3_600_000,
    paidBreakMs: 0,
    unpaidBreakMs: 0,
    unclassifiedBreakMs: 0,
    overlapStatus: null,
    overlapAuthorizationIds: [],
    ambiguous: false,
    ...patch,
  };
}

describe('actorLabel', () => {
  it('never names another reviewer', () => {
    expect(actorLabel(ME, ME)).toBe('You');
    expect(actorLabel(OTHER, ME)).toBe('Another reviewer');
    expect(actorLabel(null, ME)).toBeNull();
  });
});

describe('ranges and reasons', () => {
  it('defaults to the last 7 days, today included', () => {
    expect(recentRange('2026-12-18')).toEqual({ from: '2026-12-12', to: '2026-12-18' });
  });

  it('bounds a range by the API maximum', () => {
    expect(rangeProblem('2026-12-01', '2026-12-31', 31)).toBeNull();
    expect(rangeProblem('2026-12-01', '2027-01-01', 31)).toMatch(/at most 31/);
    expect(rangeProblem('2026-12-10', '2026-12-09', 31)).toMatch(/must not be after/);
    expect(rangeProblem('', '2026-12-09', 31)).toMatch(/both dates/);
  });

  it('requires a substantive reason', () => {
    expect(reasonProblem('  ok  ')).toMatch(/at least 5/);
    expect(reasonProblem('Checked with the supervisor')).toBeNull();
    expect(reasonProblem('x'.repeat(501))).toMatch(/at most 500/);
  });
});

describe('isStale', () => {
  it('treats version, chain and derivation conflicts as out of date', () => {
    for (const code of [
      'CONFLICT',
      'EXCEPTION_STATE',
      'ALREADY_SUPERSEDED',
      'ATTENDANCE_CHANGED',
      'ATTENDANCE_RECOMPUTE_PENDING',
      'CORRECTION_REQUEST_STALE',
    ]) {
      expect(isStale(err(code))).toBe(true);
    }
  });

  it('does not treat refusals or validation as stale', () => {
    expect(isStale(err('FORBIDDEN'))).toBe(false);
    expect(isStale(err('SELF_ENTRY'))).toBe(false);
    expect(isStale(err('VALIDATION_FAILED'))).toBe(false);
    expect(isStale(null)).toBe(false);
  });
});

describe('acceptability', () => {
  it('offers accept for wrong times and missing punches', () => {
    expect(acceptability(request({})).acceptable).toBe(true);
    expect(
      acceptability(
        request({
          kind: 'MISSING_PUNCH',
          proposed: { type: 'CLOCK_OUT', occurredAt: '2026-12-10T17:00:00-05:00' },
        }),
      ).acceptable,
    ).toBe(true);
  });

  it('never offers accept for wrong assignment, other or a missing break start', () => {
    expect(
      acceptability(request({ kind: 'WRONG_ASSIGNMENT', proposed: { assignmentId: uuid(3) } }))
        .acceptable,
    ).toBe(false);
    expect(acceptability(request({ kind: 'OTHER', proposed: {} })).acceptable).toBe(false);
    expect(
      acceptability(
        request({
          kind: 'MISSING_PUNCH',
          proposed: { type: 'BREAK_START', occurredAt: '2026-12-10T12:00:00-05:00' },
        }),
      ).acceptable,
    ).toBe(false);
  });

  it('does not offer accept once decided', () => {
    expect(acceptability(request({ status: 'REJECTED' })).acceptable).toBe(false);
  });

  it('summarises the proposal', () => {
    expect(proposalSummary(request({ kind: 'OTHER', proposed: {} }))).toBe(
      'Described in the details',
    );
    expect(
      proposalSummary(request({ kind: 'WRONG_ASSIGNMENT', proposed: { assignmentId: uuid(3) } })),
    ).toBe('Time belongs to another assignment');
  });
});

describe('evidenceChains', () => {
  it('groups corrections and voids under their root and reports the API head', () => {
    const root = event({
      effective: {
        headEventId: uuid(12),
        voided: false,
        effectiveOccurredAt: '2026-12-10T13:30:00Z',
      },
    });
    const c1 = event({
      id: uuid(11),
      type: 'CORRECTION',
      source: 'MANUAL',
      supersedesEventId: uuid(10),
      correctedOccurredAt: '2026-12-10T13:15:00Z',
      receivedAt: '2026-12-11T10:00:00Z',
    });
    const c2 = event({
      id: uuid(12),
      type: 'CORRECTION',
      source: 'MANUAL',
      supersedesEventId: uuid(11),
      correctedOccurredAt: '2026-12-10T13:30:00Z',
      receivedAt: '2026-12-11T11:00:00Z',
    });
    const [chain] = evidenceChains([root, c2, c1]);
    expect(chain!.changes.map((c) => c.id)).toEqual([uuid(11), uuid(12)]);
    expect(chain!.headEventId).toBe(uuid(12));
    expect(chain!.effectiveAt).toBe('2026-12-10T13:30:00Z');
    expect(chain!.changeable).toBe(true);
    expect(chain!.hasCorrection).toBe(true);
  });

  it('does not offer changes on voided or non-clock chains', () => {
    const voided = event({
      effective: { headEventId: uuid(13), voided: true, effectiveOccurredAt: null },
    });
    const presence = event({ id: uuid(20), rootEventId: uuid(20), type: 'PRESENCE_CONFIRM' });
    const chains = evidenceChains([voided, presence]);
    expect(chains[0]!.changeable).toBe(false);
    expect(chains[0]!.effectiveAt).toBeNull();
    expect(chains[1]!.changeable).toBe(false);
  });

  it('never shows a change whose root is not in the list on its own', () => {
    const orphan = event({ id: uuid(30), rootEventId: uuid(31), type: 'VOID' });
    expect(evidenceChains([orphan])).toEqual([]);
  });
});

describe('Toronto times', () => {
  it('builds instants with an explicit offset', () => {
    expect(torontoInstant('2026-12-10', '09:05')).toEqual({
      ok: true,
      iso: '2026-12-10T09:05:00-05:00',
    });
    expect(torontoInstant('2026-07-10', '09:05')).toEqual({
      ok: true,
      iso: '2026-07-10T09:05:00-04:00',
    });
  });

  it('refuses times that do not exist or happen twice', () => {
    const gap = torontoInstant('2026-03-08', '02:30');
    const overlap = torontoInstant('2026-11-01', '01:30');
    expect(gap.ok).toBe(false);
    expect(overlap.ok).toBe(false);
    if (!gap.ok) expect(gap.error).toMatch(/does not exist/);
    if (!overlap.ok) expect(overlap.error).toMatch(/twice/);
  });

  it('round-trips the local parts of an instant', () => {
    expect(torontoParts('2026-12-10T14:05:00Z')).toEqual({ date: '2026-12-10', time: '09:05' });
  });
});

describe('request bodies', () => {
  it('builds a manual event body', () => {
    const built = buildManualEvent(P, {
      type: 'CLOCK_IN',
      date: '2026-12-10',
      time: '08:30',
      reason: '  Kiosk was offline  ',
    });
    expect(built).toEqual({
      ok: true,
      body: {
        personId: P,
        type: 'CLOCK_IN',
        occurredAt: '2026-12-10T08:30:00-05:00',
        reason: 'Kiosk was offline',
      },
    });
  });

  it('reports each missing field', () => {
    const built = buildManualEvent(P, { type: '', date: '2026-12-10', time: '', reason: '' });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(Object.keys(built.errors).sort()).toEqual(['reason', 'time', 'type']);
  });

  it('builds a correction body', () => {
    expect(
      buildEventCorrection({ date: '2026-12-10', time: '17:00', reason: 'Left at five' }),
    ).toEqual({
      ok: true,
      body: { correctedOccurredAt: '2026-12-10T17:00:00-05:00', reason: 'Left at five' },
    });
  });

  it('names the evidence routes', () => {
    expect(ATTENDANCE_EVIDENCE_ROUTES.correct(uuid(1))).toBe(
      `/attendance/events/${uuid(1)}/correct`,
    );
    expect(ATTENDANCE_EVIDENCE_ROUTES.void(uuid(1))).toBe(`/attendance/events/${uuid(1)}/void`);
    expect(ATTENDANCE_EVIDENCE_ROUTES.personEvents(P)).toBe(`/attendance/people/${P}/events`);
  });
});

describe('allocation decisions', () => {
  it('offers unscheduled and ambiguous pieces of the owner date only, once each', () => {
    const view = dayView({
      allocations: [
        piece({ role: 'ORIGINAL' }),
        piece({
          role: 'UNSCHEDULED',
          assignmentId: null,
          startAt: '2026-12-10T16:00:00Z',
          endAt: '2026-12-10T17:00:00Z',
        }),
        piece({ ambiguous: true, startAt: '2026-12-10T12:00:00Z', endAt: '2026-12-10T13:00:00Z' }),
        piece({
          ambiguous: true,
          assignmentId: uuid(51),
          startAt: '2026-12-10T12:00:00Z',
          endAt: '2026-12-10T13:00:00Z',
        }),
        piece({ role: 'UNSCHEDULED', ownerDate: '2026-12-09' }),
      ],
    });
    const c = allocationCandidates(view, '2026-12-10');
    expect(c.map((x) => [x.startAt, x.reason])).toEqual([
      ['2026-12-10T12:00:00Z', 'AMBIGUOUS'],
      ['2026-12-10T16:00:00Z', 'UNSCHEDULED'],
    ]);
  });

  it('does not offer a piece that already has a decision', () => {
    const view = dayView({
      allocations: [
        piece({ role: 'DECIDED', ambiguous: true }),
        piece({
          role: 'UNSCHEDULED',
          startAt: '2026-12-10T16:00:00Z',
          endAt: '2026-12-10T17:00:00Z',
        }),
      ],
    });
    expect(allocationCandidates(view, '2026-12-10').map((c) => c.startAt)).toEqual([
      '2026-12-10T16:00:00Z',
    ]);
  });

  it('offers nothing outside a FULL view', () => {
    const view = dayView({ visibility: 'CLIPPED', allocations: [piece({ role: 'UNSCHEDULED' })] });
    expect(allocationCandidates(view, '2026-12-10')).toEqual([]);
    expect(allocationBlocker(view)).toMatch(/organization-wide/);
  });

  it('blocks while recalculating or without a derivation hash', () => {
    const base = dayView({});
    expect(allocationBlocker(base)).toBeNull();
    expect(
      allocationBlocker(dayView({ derivation: { ...base.derivation, recomputePending: true } })),
    ).toMatch(/recalculated/);
    expect(
      allocationBlocker(dayView({ derivation: { ...base.derivation, personDayHash: null } })),
    ).toMatch(/not been calculated/);
    expect(
      allocationBlocker(dayView({ derivation: { ...base.derivation, state: 'PHYSICAL_ONLY' } })),
    ).toMatch(/not been calculated/);
  });
});
