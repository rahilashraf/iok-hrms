import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS,
  attendanceRecalculationCommitSchema,
  attendanceRecalculationCountsSchema,
  attendanceRecalculationListQuerySchema,
  attendanceRecalculationProposalSchema,
  attendanceRecalculationSchema,
} from './attendance-recalculations.js';

/** Batch 4.6B PR-2: recalculation request and response shapes (API-CONTRACTS §10). */
describe('attendance recalculation contracts', () => {
  const rules = {
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
    recordingMethods: ['MANUAL'],
    kioskActions: [],
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  };
  const proposal = (extra: Record<string, unknown> = {}) => ({
    policyId: randomUUID(),
    version: 3,
    mode: 'NONE',
    rules,
    effectiveFrom: '2026-11-02',
    reason: 'Applies from the start of term',
    ...extra,
  });
  const counts = {
    affectedPersonDays: 12,
    changedPersonDays: 10,
    changedAssignmentDays: 11,
    approvalsInvalidated: { approved: 2, rejected: 1 },
    exceptionsRaised: 1,
    exceptionsSuperseded: 0,
  };

  it('proposal: strict, a policy version, valid revision content and a non-blank reason', () => {
    expect(attendanceRecalculationProposalSchema.safeParse(proposal()).success).toBe(true);
    for (const bad of [
      proposal({ reason: '   ' }),
      proposal({ version: 0 }),
      proposal({ effectiveFrom: '2026-13-01' }),
      proposal({ personId: randomUUID() }),
      proposal({ mode: 'TIMED' }), // TIMED needs timed rules
    ]) {
      expect(attendanceRecalculationProposalSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('counts: non-negative integers; affected Person-days at most the provisional limit', () => {
    expect(attendanceRecalculationCountsSchema.safeParse(counts).success).toBe(true);
    expect(
      attendanceRecalculationCountsSchema.safeParse({
        ...counts,
        affectedPersonDays: ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS + 1,
      }).success,
    ).toBe(false);
    expect(
      attendanceRecalculationCountsSchema.safeParse({ ...counts, exceptionsRaised: -1 }).success,
    ).toBe(false);
    expect(
      attendanceRecalculationCountsSchema.safeParse({ ...counts, personIds: [] }).success,
    ).toBe(false);
  });

  it('commit: the proposal with its token and the reviewed counts', () => {
    const body = { ...proposal(), previewToken: 'rc1.1.abc', counts };
    expect(attendanceRecalculationCommitSchema.safeParse(body).success).toBe(true);
    expect(
      attendanceRecalculationCommitSchema.safeParse({ ...body, previewToken: '' }).success,
    ).toBe(false);
    const { counts: _omit, ...noCounts } = body;
    expect(attendanceRecalculationCommitSchema.safeParse(noCounts).success).toBe(false);
  });

  it('record: revision 2 or later; no Person field is accepted', () => {
    const record = {
      id: randomUUID(),
      policyId: randomUUID(),
      revisionId: randomUUID(),
      revision: 2,
      effectiveFrom: '2026-11-02',
      committedOn: '2026-12-15',
      reason: 'Applies from the start of term',
      createdById: randomUUID(),
      createdAt: '2026-12-15T15:00:00.000Z',
      previewed: counts,
      requestedPersonDays: 12,
      pendingPersonDays: 3,
    };
    expect(attendanceRecalculationSchema.safeParse(record).success).toBe(true);
    expect(attendanceRecalculationSchema.safeParse({ ...record, revision: 1 }).success).toBe(false);
    expect(
      attendanceRecalculationSchema.safeParse({ ...record, personIds: [randomUUID()] }).success,
    ).toBe(false);
  });

  it('list query: limit 1–100 (default 50), optional policy and cursor', () => {
    expect(attendanceRecalculationListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(attendanceRecalculationListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(attendanceRecalculationListQuerySchema.safeParse({ cursor: 'x' }).success).toBe(false);
  });
});
