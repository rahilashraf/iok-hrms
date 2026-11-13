import { describe, expect, it } from 'vitest';
import {
  type DutyEvaluation,
  eligibilityOutcome,
  findingsOf,
  type QualificationState,
  type RequirementEvaluation,
  snapshotOf,
} from './eligibility.js';

const O1 = '0196f1a0-0000-7000-8000-000000000001';
const O2 = '0196f1a0-0000-7000-8000-000000000002';
const A = '0196f1a0-0000-7000-8000-0000000000a1';

function req(
  enforcement: RequirementEvaluation['enforcement'],
  state: QualificationState,
  id = `0196f1a0-0000-7000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`,
): RequirementEvaluation {
  return {
    requirementId: id,
    qualificationTypeId: '0196f1a0-0000-7000-8000-0000000000b1',
    qualificationTypeName: 'Synthetic check',
    enforcement,
    state,
    qualificationId: state === 'MISSING' ? null : '0196f1a0-0000-7000-8000-0000000000c1',
    verificationId:
      state === 'MET' || state === 'EXPIRING_SOON' ? '0196f1a0-0000-7000-8000-0000000000d1' : null,
    expiresOn: null,
  };
}

const duty = (occurrenceId: string, requirements: RequirementEvaluation[]): DutyEvaluation => ({
  occurrenceId,
  assignmentId: A,
  personId: '0196f1a0-0000-7000-8000-0000000000e1',
  evaluatedOn: '2026-12-05',
  requirements,
});

describe('eligibilityOutcome (R3 tiers, R11.2)', () => {
  it('blocks nothing and warns nothing before activation (R11.4)', () => {
    expect(
      eligibilityOutcome(
        [duty(O1, [req('BLOCKING', 'MISSING'), req('ADVISORY', 'EXPIRED')])],
        false,
      ),
    ).toEqual({ problems: [], warnings: [] });
  });

  it('BLOCKING and UNCLASSIFIED unmet block with their own codes; MISSING, UNVERIFIED and EXPIRED are unmet', () => {
    for (const state of ['MISSING', 'UNVERIFIED', 'EXPIRED'] as const) {
      const b = req('BLOCKING', state, '0196f1a0-0000-7000-8000-0000000000f1');
      const u = req('UNCLASSIFIED', state, '0196f1a0-0000-7000-8000-0000000000f2');
      expect(eligibilityOutcome([duty(O1, [b, u])], true).problems).toEqual([
        {
          code: 'SAFEGUARDING_REQUIREMENT_UNMET',
          subjectType: 'OCCURRENCE',
          subjectId: O1,
          requirementId: b.requirementId,
        },
        {
          code: 'REQUIREMENT_UNCLASSIFIED',
          subjectType: 'OCCURRENCE',
          subjectId: O1,
          requirementId: u.requirementId,
        },
      ]);
    }
  });

  it('a met requirement never blocks, whatever its classification', () => {
    for (const enforcement of ['BLOCKING', 'UNCLASSIFIED', 'ADVISORY'] as const) {
      expect(eligibilityOutcome([duty(O1, [req(enforcement, 'MET')])], true)).toEqual({
        problems: [],
        warnings: [],
      });
    }
  });

  it('ADVISORY unmet and any EXPIRING_SOON warn (never block), one warning per code', () => {
    const out = eligibilityOutcome(
      [
        duty(O2, [req('ADVISORY', 'MISSING'), req('BLOCKING', 'EXPIRING_SOON')]),
        duty(O1, [req('ADVISORY', 'UNVERIFIED')]),
      ],
      true,
    );
    expect(out.problems).toEqual([]);
    expect(out.warnings).toEqual([
      { code: 'ELIGIBILITY_ADVISORY_UNMET', subjectIds: [O1, O2] },
      { code: 'QUALIFICATION_EXPIRING', subjectIds: [O2] },
    ]);
  });
});

describe('findingsOf and snapshotOf (disclosure, S28)', () => {
  it('discloses only the requirement, its classification and the outcome', () => {
    // A fixed id: a random one contains "c1" or "d1" about 8% of the time and would
    // falsely match the disclosure assertion below.
    const unmet = req('BLOCKING', 'UNVERIFIED', '0196f1a0-0000-7000-8000-0000000000e7');
    const findings = findingsOf(duty(O1, [unmet, req('BLOCKING', 'MET')]));
    expect(findings).toEqual([
      {
        occurrenceId: O1,
        assignmentId: A,
        requirementId: unmet.requirementId,
        qualificationTypeName: 'Synthetic check',
        enforcement: 'BLOCKING',
        outcome: 'UNMET',
      },
    ]);
    expect(JSON.stringify(findings)).not.toMatch(/c1|d1|UNVERIFIED|qualificationId/);
    expect(findingsOf(duty(O1, [req('ADVISORY', 'MISSING')]), false)[0]?.occurrenceId).toBeNull();
  });

  it('records the full evaluation and only eligibility acknowledgements', () => {
    const d = duty(O1, [req('BLOCKING', 'MET')]);
    expect(snapshotOf(d, true, ['SELF_PREPARED', 'QUALIFICATION_EXPIRING'])).toEqual({
      enforcement: 'ACTIVE',
      evaluatedOn: '2026-12-05',
      requirements: d.requirements,
      acknowledged: ['QUALIFICATION_EXPIRING'],
      acknowledgementReason: null,
    });
    expect(snapshotOf(d, true, ['ELIGIBILITY_ADVISORY_UNMET'], 'Synthetic reason')).toMatchObject({
      acknowledged: ['ELIGIBILITY_ADVISORY_UNMET'],
      acknowledgementReason: 'Synthetic reason',
    });
    expect(snapshotOf(d, false, []).enforcement).toBe('NOT_ACTIVE');
  });
});
