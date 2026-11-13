import { describe, expect, it } from 'vitest';
import {
  cancelCoverageAssignmentRequestSchema,
  COVERAGE_ROUTES,
  coverageBoardQuerySchema,
  createCoverageAssignmentRequestSchema,
  createCoverageRequirementRequestSchema,
  releaseCoverageRequirementRequestSchema,
  stageCoverageAssignmentRequestSchema,
  withdrawCoverageRequirementRequestSchema,
} from './coverage.js';

const id = '0196f1a0-0000-7000-8000-000000000001';

describe('coverage contracts (Batch 3.4B; R12, §4/§10.2 reconciled)', () => {
  it('requests default to EXPLORING (§10.2); times come in pairs; notes ≤ 300; strict', () => {
    expect(createCoverageRequirementRequestSchema.parse({ reasonCategory: 'ILLNESS' })).toEqual({
      reasonCategory: 'ILLNESS',
      releaseState: 'EXPLORING',
    });
    expect(
      createCoverageRequirementRequestSchema.safeParse({
        reasonCategory: 'ILLNESS',
        localStartTime: '08:30',
      }).success,
    ).toBe(false);
    expect(
      createCoverageRequirementRequestSchema.safeParse({
        reasonCategory: 'ILLNESS',
        note: 'x'.repeat(301),
      }).success,
    ).toBe(false);
    for (const bad of [
      { reasonCategory: 'MEDICAL' },
      { reasonCategory: 'OTHER', releaseState: 'WITHDRAWN' },
      { reasonCategory: 'OTHER', startAt: '2027-01-01T09:00:00Z' },
    ]) {
      expect(createCoverageRequirementRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('coverage: PROPOSED or DRAFT only; pay categories only (S15); warnings with a reason', () => {
    const base = {
      substituteAssignmentId: id,
      localStartTime: '08:30',
      localEndTime: '10:00',
      payArrangement: 'TO_BE_DETERMINED',
    };
    expect(createCoverageAssignmentRequestSchema.safeParse(base).success).toBe(true);
    expect(
      createCoverageAssignmentRequestSchema.safeParse({ ...base, status: 'CONFIRMED' }).success,
    ).toBe(false);
    expect(createCoverageAssignmentRequestSchema.safeParse({ ...base, payRate: 30 }).success).toBe(
      false,
    );
    expect(
      createCoverageAssignmentRequestSchema.safeParse({ ...base, payArrangement: 'HOURLY' })
        .success,
    ).toBe(false);
    expect(
      createCoverageAssignmentRequestSchema.safeParse({
        ...base,
        acknowledgeWarnings: ['POSITION_DIFFERENT'],
        eligibilityAcknowledgementReason: 'Reviewed',
      }).success,
    ).toBe(true);
    expect(stageCoverageAssignmentRequestSchema.safeParse({ version: 1 }).success).toBe(true);
    expect(cancelCoverageAssignmentRequestSchema.safeParse({ version: 1 }).success).toBe(true);
    expect(
      releaseCoverageRequirementRequestSchema.safeParse({ version: 1, reasonCategory: 'LEAVE' })
        .success,
    ).toBe(true);
    expect(withdrawCoverageRequirementRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('board: at most 200 per page; to ≥ from', () => {
    expect(
      coverageBoardQuerySchema.safeParse({ programId: id, from: '2027-01-02', to: '2027-01-01' })
        .success,
    ).toBe(false);
    expect(
      coverageBoardQuerySchema.safeParse({
        programId: id,
        from: '2027-01-01',
        to: '2027-01-02',
        limit: '201',
      }).success,
    ).toBe(false);
    expect(COVERAGE_ROUTES.stage(id)).toBe(`/schedules/coverage-assignments/${id}/stage`);
  });
});
