import { describe, expect, it } from 'vitest';
import type { DutyEvaluation } from './eligibility.js';
import {
  assessmentOf,
  type DutyFacts,
  structuralRefusals,
  type SubstituteFacts,
} from './coverage-substitute.js';

const duty: DutyFacts = {
  id: 'o1',
  personId: 'holder',
  programId: 'school',
  positionId: 'teacher',
  localDate: new Date('2027-01-10T00:00:00Z'),
  holderEngagementKind: 'EMPLOYMENT',
  slotManagement: null,
};
const sub: SubstituteFacts = {
  assignmentId: 'a2',
  personId: 'sub',
  status: 'ACTIVE',
  startDate: new Date('2026-01-01T00:00:00Z'),
  endDate: null,
  programId: 'school',
  positionId: 'teacher',
  kind: 'SUPPLY_POOL',
  engagementKind: 'TEMPORARY_PAID',
  protectedPerson: false,
  displayName: 'S',
};
const evaluation = (
  reqs: { enforcement: 'BLOCKING' | 'ADVISORY' | 'UNCLASSIFIED'; state: string }[],
): DutyEvaluation => ({
  occurrenceId: 'o1',
  assignmentId: 'a2',
  personId: 'sub',
  evaluatedOn: '2027-01-10',
  requirements: reqs.map((r, i) => ({
    requirementId: `r${i}`,
    qualificationTypeId: 't',
    qualificationTypeName: 'Check',
    enforcement: r.enforcement,
    state: r.state as 'MET',
    qualificationId: null,
    verificationId: null,
    expiresOn: null,
  })),
});

describe('substitute assessment (Batch 3.4B; S12–S14, R3, R-M3)', () => {
  it('structural refusals: inactive, not current, wrong program, self, volunteer for paid, protected on a program slot', () => {
    expect(structuralRefusals(duty, sub)).toEqual([]);
    expect(structuralRefusals(duty, { ...sub, status: 'CANCELLED' })).toEqual([
      'ASSIGNMENT_NOT_ACTIVE',
    ]);
    expect(structuralRefusals(duty, { ...sub, endDate: new Date('2027-01-09T00:00:00Z') })).toEqual(
      ['ASSIGNMENT_NOT_CURRENT'],
    );
    expect(
      structuralRefusals(duty, { ...sub, startDate: new Date('2027-01-11T00:00:00Z') }),
    ).toEqual(['ASSIGNMENT_NOT_CURRENT']);
    expect(structuralRefusals(duty, { ...sub, programId: 'weekend' })).toEqual(['WRONG_PROGRAM']);
    expect(structuralRefusals(duty, { ...sub, personId: 'holder' })).toEqual(['SELF_COVERAGE']);
    expect(structuralRefusals(duty, { ...sub, engagementKind: 'VOLUNTEER' })).toEqual([
      'VOLUNTEER_FOR_PAID',
    ]);
    expect(
      structuralRefusals(
        { ...duty, holderEngagementKind: 'VOLUNTEER' },
        { ...sub, engagementKind: 'VOLUNTEER' },
      ),
    ).toEqual([]);
    expect(
      structuralRefusals({ ...duty, slotManagement: 'PROGRAM' }, { ...sub, protectedPerson: true }),
    ).toEqual(['PROTECTED_PERSON_SLOT']);
    expect(
      structuralRefusals(
        { ...duty, slotManagement: 'ORGANIZATION' },
        { ...sub, protectedPerson: true },
      ),
    ).toEqual([]);
  });

  it('qualification tiers apply only when enforcement is active (P34A-5); position warns always (P34B-6)', () => {
    const e = evaluation([
      { enforcement: 'BLOCKING', state: 'UNVERIFIED' },
      { enforcement: 'ADVISORY', state: 'MISSING' },
      { enforcement: 'BLOCKING', state: 'EXPIRING_SOON' },
    ]);
    const before = assessmentOf(duty, { ...sub, positionId: 'helper' }, e, false);
    expect(before.refusals).toEqual([]);
    expect(before.warnings).toEqual(['POSITION_DIFFERENT']);
    expect(before.findings).toHaveLength(3);
    const after = assessmentOf(duty, sub, e, true);
    expect(after.refusals).toEqual(['SAFEGUARDING_REQUIREMENT_UNMET']);
    expect(after.warnings).toEqual(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']);
    expect(
      assessmentOf(duty, sub, evaluation([{ enforcement: 'UNCLASSIFIED', state: 'MISSING' }]), true)
        .refusals,
    ).toEqual(['REQUIREMENT_UNCLASSIFIED']);
    expect(
      assessmentOf(duty, sub, evaluation([{ enforcement: 'BLOCKING', state: 'MET' }]), true),
    ).toMatchObject({ refusals: [], warnings: [] });
    // Findings never name the coverage key: their subject is the substitute's assignment.
    expect(after.findings.every((f) => f.occurrenceId === null && f.assignmentId === 'a2')).toBe(
      true,
    );
  });
});
