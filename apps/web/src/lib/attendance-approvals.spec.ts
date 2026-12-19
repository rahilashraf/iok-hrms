import {
  ATTENDANCE_APPROVAL_OUTCOMES,
  type AttendanceApproval,
  type AttendanceApprovalListItem,
  type AttendanceApprovalResultItem,
} from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_OUTCOME,
  APPROVAL_STATUS,
  decisionBlocker,
  decisionItem,
  itemKey,
  overrideOffered,
  settlement,
  summarizeResults,
} from './attendance-approvals';

const P = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const HASH = 'a'.repeat(64);

const approval = (over: Partial<AttendanceApproval> = {}): AttendanceApproval => ({
  id: '33333333-3333-4333-8333-333333333333',
  personId: P,
  date: '2026-12-10',
  assignmentId: A,
  status: 'APPROVED',
  derivationHash: HASH,
  decidedByUserId: '44444444-4444-4444-8444-444444444444',
  decidedAt: '2026-12-11T15:00:00.000Z',
  decisionReason: null,
  separationOverride: false,
  lastAction: 'APPROVED',
  lastCause: null,
  lastChangedAt: '2026-12-11T15:00:00.000Z',
  version: 2,
  ...over,
});

const item = (over: Partial<AttendanceApprovalListItem> = {}): AttendanceApprovalListItem => ({
  personId: P,
  date: '2026-12-10',
  assignmentId: A,
  programId: null,
  derivationState: 'FULL',
  derivationHash: HASH,
  approvalStatus: 'PENDING',
  approval: null,
  recomputePending: false,
  settled: false,
  ...over,
});

const result = (
  outcome: AttendanceApprovalResultItem['outcome'],
  over: Partial<AttendanceApprovalResultItem> = {},
): AttendanceApprovalResultItem => ({
  personId: P,
  date: '2026-12-10',
  assignmentId: A,
  outcome,
  approvalId: null,
  version: null,
  currentHash: null,
  exceptionIds: null,
  separationOverride: false,
  ...over,
});

describe('settlement', () => {
  it('is Settled only when the API says so', () => {
    expect(settlement(item({ approvalStatus: 'APPROVED', settled: true })).label).toBe('Settled');
  });

  it('never treats an approval alone as settled', () => {
    const s = settlement(item({ approvalStatus: 'APPROVED', approval: approval() }));
    expect(s.label).toBe('Not settled');
    expect(s.tone).toBe('warning');
  });

  it('explains a pending recalculation on an approved day', () => {
    const s = settlement(item({ approvalStatus: 'APPROVED', recomputePending: true }));
    expect(s.label).toBe('Not settled');
    expect(s.detail).toMatch(/recalculation is pending/i);
  });

  it('shows pending and rejected days as not settled, without a note', () => {
    expect(settlement(item()).detail).toBeNull();
    expect(settlement(item({ approvalStatus: 'REJECTED' })).label).toBe('Not settled');
  });

  it('never describes anything as payroll-ready', () => {
    const texts = [
      ...[true, false].flatMap((settled) =>
        (['PENDING', 'APPROVED', 'REJECTED'] as const).flatMap((approvalStatus) =>
          [true, false].map((recomputePending) => {
            const s = settlement(item({ settled, approvalStatus, recomputePending }));
            return `${s.label} ${s.detail ?? ''}`;
          }),
        ),
      ),
      ...Object.values(APPROVAL_OUTCOME).map((o) => `${o.label} ${o.detail}`),
      ...Object.values(APPROVAL_STATUS).map((s) => s.label),
    ];
    for (const t of texts) expect(t).not.toMatch(/payroll|payable|ready to pay/i);
  });
});

describe('decisionBlocker and decisionItem', () => {
  it('allows a pending, completely calculated day with a hash', () => {
    expect(decisionBlocker(item())).toBeNull();
    expect(decisionItem(item())).toEqual({
      personId: P,
      date: '2026-12-10',
      assignmentId: A,
      derivationHash: HASH,
    });
  });

  it('binds the request to the hash the reviewer saw (never another)', () => {
    const other = 'b'.repeat(64);
    expect(decisionItem(item({ derivationHash: other }))?.derivationHash).toBe(other);
  });

  it('refuses to build a request while a recalculation is pending', () => {
    expect(decisionBlocker(item({ recomputePending: true }))).toMatch(/recalculation/i);
    expect(decisionItem(item({ recomputePending: true }))).toBeNull();
  });

  it('refuses a day that is not completely calculated', () => {
    for (const derivationState of [
      'NONE',
      'PHYSICAL_ONLY',
      'PROVISIONAL',
      'UNDERIVABLE',
    ] as const) {
      expect(decisionItem(item({ derivationState, derivationHash: null }))).toBeNull();
    }
    expect(decisionItem(item({ derivationHash: null }))).toBeNull();
  });

  it('asks for a reopen when a decision is recorded', () => {
    for (const approvalStatus of ['APPROVED', 'REJECTED'] as const) {
      expect(decisionBlocker(item({ approvalStatus }))).toMatch(/reopened/i);
      expect(decisionItem(item({ approvalStatus }))).toBeNull();
    }
  });
});

describe('outcomes', () => {
  it('labels every API outcome', () => {
    for (const o of ATTENDANCE_APPROVAL_OUTCOMES) {
      expect(APPROVAL_OUTCOME[o].label.length).toBeGreaterThan(0);
      expect(APPROVAL_OUTCOME[o].detail.length).toBeGreaterThan(0);
    }
  });

  it('says nothing changed for every refusal', () => {
    for (const o of ATTENDANCE_APPROVAL_OUTCOMES) {
      if (o === 'APPROVED' || o === 'REJECTED') continue;
      expect(APPROVAL_OUTCOME[o].detail).toMatch(/nothing (changed|new was recorded)/i);
    }
  });

  it('asks for a refresh after a stale or pending result', () => {
    expect(APPROVAL_OUTCOME.ATTENDANCE_CHANGED.refresh).toBe(true);
    expect(APPROVAL_OUTCOME.ATTENDANCE_RECOMPUTE_PENDING.refresh).toBe(true);
    expect(APPROVAL_OUTCOME.APPROVED.refresh).toBe(false);
  });

  it('summarizes a batch by outcome', () => {
    const s = summarizeResults([
      result('APPROVED'),
      result('APPROVED'),
      result('ATTENDANCE_CHANGED'),
      result('SELF_APPROVAL'),
      result('SELF_APPROVAL'),
    ]);
    expect(s.done).toBe(2);
    expect(s.others).toEqual(
      expect.arrayContaining([
        { outcome: 'ATTENDANCE_CHANGED', count: 1 },
        { outcome: 'SELF_APPROVAL', count: 2 },
      ]),
    );
  });
});

describe('overrideOffered', () => {
  it('is offered only to an organization approver after a separation refusal', () => {
    expect(overrideOffered('SEPARATION_OF_DUTIES', true)).toBe(true);
    expect(overrideOffered('SEPARATION_OF_DUTIES', false)).toBe(false);
  });

  it('is never offered for self-approval or any other outcome', () => {
    for (const o of ATTENDANCE_APPROVAL_OUTCOMES) {
      if (o === 'SEPARATION_OF_DUTIES') continue;
      expect(overrideOffered(o, true)).toBe(false);
    }
    expect(overrideOffered(undefined, true)).toBe(false);
  });
});

describe('itemKey', () => {
  it('matches results to rows regardless of letter case', () => {
    expect(itemKey({ personId: P.toUpperCase(), date: '2026-12-10', assignmentId: A })).toBe(
      itemKey(item()),
    );
  });
});
