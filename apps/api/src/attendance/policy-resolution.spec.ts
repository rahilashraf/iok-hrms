import type { AttendancePolicyRules } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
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
  contextRecorded: true,
  contextChangedOn: null,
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

  it('historical context: unreliable on or before a recorded position/program change, unless an ASSIGNMENT binding wins', () => {
    const org = binding('ORGANIZATION', ORG, P_ORG, '2027-01-01');
    const changed = assignment({ contextChangedOn: '2027-03-10' });
    const f = facts([org], allRevisions, changed);
    expect(resolveFromFacts(f, A, '2027-03-10')).toMatchObject({
      code: 'POLICY_CONTEXT_UNRELIABLE',
      diagnostic: { cause: 'ASSIGNMENT_CONTEXT_CHANGED' },
    });
    expect(resolveFromFacts(f, A, '2027-03-09')).toMatchObject({
      code: 'POLICY_CONTEXT_UNRELIABLE',
    });
    expect(resolveFromFacts(f, A, '2027-03-11').ok).toBe(true);
    const unrecorded = facts([org], allRevisions, assignment({ contextRecorded: false }));
    expect(resolveFromFacts(unrecorded, A, '2027-03-11')).toMatchObject({
      diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
    });
    const withAssignmentBinding = facts(
      [org, binding('ASSIGNMENT', A, P_ASG, '2027-01-01')],
      allRevisions,
      changed,
    );
    expect(resolveFromFacts(withAssignmentBinding, A, '2027-03-09')).toMatchObject({
      ok: true,
      resolution: { level: 'ASSIGNMENT' },
    });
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
