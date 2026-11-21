import type { AttendancePolicyRules } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import type { ContextInterval } from './assignment-context.js';
import {
  type AssignmentContextFacts,
  type BindingFacts,
  datesBetween,
  nextDate,
  organizationRevisionFromFacts,
  type PolicyFacts,
  previousDate,
  resolveFromFacts,
  type RevisionFacts,
} from './policy-resolution.js';

const ORG = '0193c000-0000-7000-8000-000000000001';
const A = '0193c000-0000-7000-8000-0000000000a1';
const POS = '0193c000-0000-7000-8000-0000000000b1';
const PROG = '0193c000-0000-7000-8000-0000000000c1';
const POS2 = '0193c000-0000-7000-8000-0000000000b2';
const PROG2 = '0193c000-0000-7000-8000-0000000000c2';

const interval = (over: Partial<ContextInterval> = {}): ContextInterval => ({
  positionId: POS,
  programId: PROG,
  reliable: true,
  provenance: 'CREATED',
  validFrom: null,
  validTo: null,
  fromDate: null,
  toDate: null,
  ...over,
});

const rules = (marker: number): AttendancePolicyRules => ({
  recordingMethods: ['MANUAL'],
  kioskActions: [],
  rounding: 'NONE',
  approval: { required: marker % 2 === 0, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: false },
});

const assignment = (over: Partial<AssignmentContextFacts> = {}): AssignmentContextFacts => ({
  assignmentId: A,
  personId: '0193c000-0000-7000-8000-0000000000d1',
  positionId: POS,
  programId: PROG,
  startDate: '2027-01-01',
  endDate: null,
  status: 'ACTIVE',
  intervals: [interval()],
  ...over,
});

let seq = 0;
const id = () => `0193c000-0000-7000-8000-${(++seq).toString(16).padStart(12, '0')}`;

function binding(
  level: BindingFacts['level'],
  targetId: string,
  policyId: string,
  effectiveFrom: string,
  effectiveTo: string | null = null,
): BindingFacts {
  return { id: id(), policyId, level, targetId, effectiveFrom, effectiveTo };
}

function revision(
  policyId: string,
  n: number,
  effectiveFrom: string,
  effectiveTo: string | null = null,
): RevisionFacts {
  return {
    id: id(),
    policyId,
    revision: n,
    effectiveFrom,
    effectiveTo,
    mode: 'NONE',
    rules: rules(n),
  };
}

function facts(
  bindings: BindingFacts[],
  revisions: RevisionFacts[],
  a: AssignmentContextFacts = assignment(),
): PolicyFacts {
  const b = new Map<string, BindingFacts[]>();
  for (const x of bindings)
    b.set(`${x.level}:${x.targetId}`, [...(b.get(`${x.level}:${x.targetId}`) ?? []), x]);
  const r = new Map<string, RevisionFacts[]>();
  for (const x of revisions) r.set(x.policyId, [...(r.get(x.policyId) ?? []), x]);
  return {
    organizationId: ORG,
    assignments: new Map([[a.assignmentId, a]]),
    bindings: b,
    revisions: r,
  };
}

const P_ORG = 'p-org';
const P_PROG = 'p-prog';
const P_POS = 'p-pos';
const P_ASG = 'p-asg';
const allRevisions = [P_ORG, P_PROG, P_POS, P_ASG].map((p) => revision(p, 1, '2027-01-01'));

describe('attendance policy resolution (pure)', () => {
  it('AT32: ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION, first level wins', () => {
    const org = binding('ORGANIZATION', ORG, P_ORG, '2027-01-01');
    const prog = binding('PROGRAM', PROG, P_PROG, '2027-02-01');
    const pos = binding('POSITION', POS, P_POS, '2027-03-01');
    const asg = binding('ASSIGNMENT', A, P_ASG, '2027-04-01');
    const f = facts([org, prog, pos, asg], allRevisions);
    const level = (date: string) => {
      const o = resolveFromFacts(f, A, date);
      return o.ok ? o.resolution.level : o.code;
    };
    expect(level('2027-01-15')).toBe('ORGANIZATION');
    expect(level('2027-02-15')).toBe('PROGRAM');
    expect(level('2027-03-15')).toBe('POSITION');
    expect(level('2027-04-15')).toBe('ASSIGNMENT');
  });

  it('returns the whole winning revision, never merged fields', () => {
    const f = facts(
      [
        binding('ORGANIZATION', ORG, P_ORG, '2027-01-01'),
        binding('ASSIGNMENT', A, P_ASG, '2027-01-01'),
      ],
      [revision(P_ORG, 1, '2027-01-01'), { ...revision(P_ASG, 3, '2027-01-01'), rules: rules(3) }],
    );
    const o = resolveFromFacts(f, A, '2027-01-02');
    expect(o.ok && o.resolution.rules).toEqual(rules(3));
    expect(o.ok && o.resolution.policyId).toBe(P_ASG);
  });

  it('missing organization default: POLICY_UNRESOLVED, nothing substituted', () => {
    const o = resolveFromFacts(facts([], []), A, '2027-01-02');
    expect(o).toMatchObject({ ok: false, code: 'POLICY_UNRESOLVED' });
  });

  it('uses the revision effective on the date (inclusive boundaries), not the newest', () => {
    const f = facts(
      [binding('ORGANIZATION', ORG, P_ORG, '2027-01-01')],
      [revision(P_ORG, 1, '2027-01-01', '2027-01-31'), revision(P_ORG, 2, '2027-02-01')],
    );
    const rev = (d: string) => {
      const o = resolveFromFacts(f, A, d);
      return o.ok ? o.resolution.revision : o.code;
    };
    expect(rev('2027-01-31')).toBe(1);
    expect(rev('2027-02-01')).toBe(2);
    expect(rev('2027-12-31')).toBe(2);
  });

  it('binding boundaries are inclusive; a replaced binding governs only its own dates', () => {
    const first = binding('PROGRAM', PROG, P_PROG, '2027-01-01', '2027-01-31');
    const second = binding('PROGRAM', PROG, P_POS, '2027-02-01');
    const f = facts(
      [binding('ORGANIZATION', ORG, P_ORG, '2027-01-01'), first, second],
      allRevisions,
    );
    const policy = (d: string) => {
      const o = resolveFromFacts(f, A, d);
      return o.ok ? o.resolution.policyId : o.code;
    };
    expect(policy('2027-01-31')).toBe(P_PROG);
    expect(policy('2027-02-01')).toBe(P_POS);
  });

  it('equal-specificity conflicts fail deterministically with the binding ids', () => {
    const x = binding('POSITION', POS, P_POS, '2027-01-01');
    const y = binding('POSITION', POS, P_PROG, '2027-01-10');
    const o = resolveFromFacts(facts([x, y], allRevisions), A, '2027-01-15');
    expect(o).toMatchObject({
      ok: false,
      code: 'POLICY_RESOLUTION_CONFLICT',
      diagnostic: {
        cause: 'EQUAL_SPECIFICITY',
        level: 'POSITION',
        bindingIds: [x.id, y.id].sort(),
      },
    });
  });

  it('refuses dates outside the assignment or a cancelled assignment', () => {
    const f = facts(
      [binding('ORGANIZATION', ORG, P_ORG, '2026-01-01')],
      [revision(P_ORG, 1, '2026-01-01')],
      assignment({ endDate: '2027-06-30' }),
    );
    expect(resolveFromFacts(f, A, '2026-12-31')).toMatchObject({
      code: 'ASSIGNMENT_NOT_IN_EFFECT',
    });
    expect(resolveFromFacts(f, A, '2027-07-01')).toMatchObject({
      code: 'ASSIGNMENT_NOT_IN_EFFECT',
    });
    expect(resolveFromFacts(f, A, '2027-06-30').ok).toBe(true);
    const cancelled = facts(
      [binding('ORGANIZATION', ORG, P_ORG, '2026-01-01')],
      [revision(P_ORG, 1, '2026-01-01')],
      assignment({ status: 'CANCELLED' }),
    );
    expect(resolveFromFacts(cancelled, A, '2027-01-02')).toMatchObject({
      code: 'ASSIGNMENT_NOT_IN_EFFECT',
    });
  });

  it('historical context (4.1A, H2): each date uses its own recorded context; a transition day is ambiguous unless an ASSIGNMENT binding wins', () => {
    const org = binding('ORGANIZATION', ORG, P_ORG, '2027-01-01');
    const posOld = binding('POSITION', POS, P_POS, '2027-01-01');
    const progNew = binding('PROGRAM', PROG2, P_PROG, '2027-01-01');
    // Transferred (and repositioned) during 2027-03-10.
    const transferred = assignment({
      positionId: POS2,
      programId: PROG2,
      intervals: [
        interval({ toDate: '2027-03-10', validTo: new Date('2027-03-10T15:00:00Z') }),
        interval({
          positionId: POS2,
          programId: PROG2,
          provenance: 'TRANSITION',
          validFrom: new Date('2027-03-10T15:00:00Z'),
          fromDate: '2027-03-10',
        }),
      ],
    });
    const f = facts([org, posOld, progNew], allRevisions, transferred);
    expect(resolveFromFacts(f, A, '2027-03-10')).toMatchObject({
      code: 'POLICY_CONTEXT_UNRELIABLE',
      diagnostic: { cause: 'ASSIGNMENT_CONTEXT_CHANGED' },
    });
    // Before: the old position's binding (never the current position or program).
    expect(resolveFromFacts(f, A, '2027-03-09')).toMatchObject({
      ok: true,
      resolution: { level: 'POSITION', targetId: POS },
    });
    // After: the new program's binding (the old position's binding no longer applies).
    expect(resolveFromFacts(f, A, '2027-03-11')).toMatchObject({
      ok: true,
      resolution: { level: 'PROGRAM', targetId: PROG2 },
    });
    // A transition exactly at local midnight leaves both days unambiguous.
    const midnight = assignment({
      intervals: [
        interval({ toDate: '2027-03-09' }),
        interval({ positionId: POS2, programId: PROG2, fromDate: '2027-03-10' }),
      ],
    });
    const m = facts([org, posOld, progNew], allRevisions, midnight);
    expect(resolveFromFacts(m, A, '2027-03-09')).toMatchObject({ resolution: { targetId: POS } });
    expect(resolveFromFacts(m, A, '2027-03-10')).toMatchObject({ resolution: { targetId: PROG2 } });
    // Unknown legacy history before the migration baseline: unreliable on those dates, and on
    // the baseline day itself; reliable afterwards.
    const legacy = assignment({
      intervals: [
        interval({
          positionId: null,
          programId: null,
          reliable: false,
          provenance: 'UNKNOWN_LEGACY',
          toDate: '2027-03-05',
        }),
        interval({ provenance: 'MIGRATION_BASELINE', fromDate: '2027-03-05' }),
      ],
    });
    const l = facts([org], allRevisions, legacy);
    for (const date of ['2027-02-01', '2027-03-05']) {
      expect(resolveFromFacts(l, A, date)).toMatchObject({
        code: 'POLICY_CONTEXT_UNRELIABLE',
        diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
      });
    }
    expect(resolveFromFacts(l, A, '2027-03-06').ok).toBe(true);
    // No interval at all (never expected): unrecorded, never the current values.
    const none = facts([org], allRevisions, assignment({ intervals: [] }));
    expect(resolveFromFacts(none, A, '2027-03-06')).toMatchObject({
      diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
    });
    // An ASSIGNMENT binding resolves the policy whatever the context.
    for (const a of [transferred, legacy]) {
      const withAssignmentBinding = facts(
        [org, binding('ASSIGNMENT', A, P_ASG, '2027-01-01')],
        allRevisions,
        a,
      );
      expect(resolveFromFacts(withAssignmentBinding, A, '2027-03-05')).toMatchObject({
        ok: true,
        resolution: { level: 'ASSIGNMENT' },
      });
    }
  });

  it('P4-D29: the organization revision is selected independently of the assignment winner', () => {
    const f = facts(
      [
        binding('ORGANIZATION', ORG, P_ORG, '2027-01-01'),
        binding('ASSIGNMENT', A, P_ASG, '2027-01-01'),
      ],
      allRevisions,
    );
    const asg = resolveFromFacts(f, A, '2027-01-05');
    const org = organizationRevisionFromFacts(f, '2027-01-05');
    expect(asg.ok && asg.resolution.policyId).toBe(P_ASG);
    expect(org.ok && org.revision?.policyId).toBe(P_ORG);
    expect(organizationRevisionFromFacts(facts([], []), '2027-01-05').ok).toBe(false);
    const invalid = facts(
      [binding('ORGANIZATION', ORG, P_ORG, '2027-01-01')],
      [{ ...revision(P_ORG, 1, '2027-01-01'), valid: false }],
    );
    expect(organizationRevisionFromFacts(invalid, '2027-01-05')).toMatchObject({
      ok: false,
      failure: { code: 'POLICY_UNRESOLVED', diagnostic: { cause: 'INVALID_STORED_RULES' } },
    });
    expect(resolveFromFacts(invalid, A, '2027-01-05')).toMatchObject({
      code: 'POLICY_UNRESOLVED',
      diagnostic: { cause: 'INVALID_STORED_RULES' },
    });
  });

  it('calendar helpers are time-zone free across DST dates', () => {
    expect(nextDate('2027-03-13')).toBe('2027-03-14');
    expect(nextDate('2027-03-14')).toBe('2027-03-15');
    expect(previousDate('2027-11-07')).toBe('2027-11-06');
    expect(nextDate('2028-02-28')).toBe('2028-02-29');
    expect(datesBetween('2027-03-12', '2027-03-15')).toEqual([
      '2027-03-12',
      '2027-03-13',
      '2027-03-14',
      '2027-03-15',
    ]);
  });
});
