import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_CORRECTION_OPEN_MAX,
  attendanceCorrectionCreateSchema,
  attendanceCorrectionListQuerySchema,
  attendanceCorrectionRejectSchema,
  attendanceCorrectionRequestSchema,
} from './attendance-corrections.js';
import {
  ATTENDANCE_EXCEPTION_BULK_MAX,
  attendanceExceptionBulkDismissSchema,
  attendanceExceptionBulkResultSchema,
  attendanceExceptionItemSchema,
  attendanceExceptionListQuerySchema,
  attendanceExceptionReopenSchema,
  attendanceExceptionResolveSchema,
} from './attendance-exceptions.js';
import { AUDIT_ACTIONS } from './audit.js';
import { ERROR_CODES } from './problem.js';

/** Batch 4.6-min A contracts (API-CONTRACTS §7, §8; OPEN-DECISIONS §0o D2–D5). */
describe('attendance exception contracts', () => {
  it('list query: defaults, a bounded range, cursor shape, no unknown keys', () => {
    expect(
      attendanceExceptionListQuerySchema.parse({ from: '2027-01-01', to: '2027-01-31' }),
    ).toEqual({ from: '2027-01-01', to: '2027-01-31', status: 'OPEN', limit: 50 });
    expect(
      attendanceExceptionListQuerySchema.safeParse({ from: '2027-01-01', to: '2027-02-01' })
        .success,
    ).toBe(false);
    expect(
      attendanceExceptionListQuerySchema.safeParse({ from: '2027-01-02', to: '2027-01-01' })
        .success,
    ).toBe(false);
    expect(
      attendanceExceptionListQuerySchema.safeParse({
        from: '2027-01-01',
        to: '2027-01-01',
        cursor: `2027-01-01.${randomUUID()}`,
        limit: '100',
      }).success,
    ).toBe(true);
    for (const bad of [{ cursor: 'x' }, { limit: 101 }, { personId: randomUUID() }]) {
      expect(
        attendanceExceptionListQuerySchema.safeParse({
          from: '2027-01-01',
          to: '2027-01-01',
          ...bad,
        }).success,
      ).toBe(false);
    }
  });

  it('resolve: a reason, no link or allocation in Batch A, version required', () => {
    const ok = { version: 1, resolution: 'RESOLVED', reason: 'Checked it' };
    expect(attendanceExceptionResolveSchema.safeParse(ok).success).toBe(true);
    expect(
      attendanceExceptionResolveSchema.safeParse({ ...ok, linkOccurrenceId: null }).success,
    ).toBe(true);
    for (const bad of [
      { ...ok, reason: '  ab  ' },
      { ...ok, reason: 'x'.repeat(501) },
      { ...ok, resolution: 'OPEN' },
      { ...ok, resolution: 'SUPERSEDED' },
      { ...ok, version: 0 },
      { ...ok, linkOccurrenceId: randomUUID() },
      { ...ok, allocateToAssignmentId: randomUUID() },
      { ...ok, extra: true },
    ]) {
      expect(attendanceExceptionResolveSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      attendanceExceptionReopenSchema.safeParse({ version: 2, reason: 'Look again' }).success,
    ).toBe(true);
    expect(attendanceExceptionReopenSchema.safeParse({ version: 2 }).success).toBe(false);
  });

  it('bulk dismiss: 1–100 distinct items (case-insensitive) with versions', () => {
    const id = randomUUID();
    const reason = 'Bulk dismissal';
    expect(
      attendanceExceptionBulkDismissSchema.safeParse({ items: [{ id, version: 1 }], reason })
        .success,
    ).toBe(true);
    expect(attendanceExceptionBulkDismissSchema.safeParse({ items: [], reason }).success).toBe(
      false,
    );
    expect(
      attendanceExceptionBulkDismissSchema.safeParse({
        items: [
          { id, version: 1 },
          { id: id.toUpperCase(), version: 1 },
        ],
        reason,
      }).success,
    ).toBe(false);
    expect(
      attendanceExceptionBulkDismissSchema.safeParse({
        items: Array.from({ length: ATTENDANCE_EXCEPTION_BULK_MAX + 1 }, () => ({
          id: randomUUID(),
          version: 1,
        })),
        reason,
      }).success,
    ).toBe(false);
    expect(
      attendanceExceptionBulkResultSchema.safeParse({
        results: [{ id, outcome: 'SELF_ENTRY', version: null }],
      }).success,
    ).toBe(true);
    expect(
      attendanceExceptionBulkResultSchema.safeParse({
        results: [{ id, outcome: 'APPROVED', version: null }],
      }).success,
    ).toBe(false);
  });

  it('item: visibility is one of FULL, SCOPED, MINIMAL', () => {
    const base = {
      id: randomUUID(),
      personId: randomUUID(),
      localDate: '2027-01-01',
      type: 'MISSING_CLOCK_OUT',
      severity: 'REVIEW',
      status: 'OPEN',
      version: 1,
      visibility: 'MINIMAL',
      ownerProgramId: null,
      occurrenceId: null,
      sessionId: null,
      eventId: null,
      breakId: null,
      confirmationId: null,
      details: null,
      resolvedByUserId: null,
      resolutionReason: null,
      resolvedAt: null,
      createdAt: '2027-01-01T12:00:00.000Z',
      updatedAt: '2027-01-01T12:00:00.000Z',
    };
    expect(attendanceExceptionItemSchema.safeParse(base).success).toBe(true);
    expect(
      attendanceExceptionItemSchema.safeParse({ ...base, visibility: 'CLIPPED' }).success,
    ).toBe(false);
  });
});

describe('attendance correction request contracts', () => {
  const at = '2027-01-04T09:00:00-05:00';
  const base = { localDate: '2027-01-04', reason: 'Forgot to clock in' };

  it('accepts exactly the four kinds with their own proposal shapes', () => {
    for (const body of [
      { ...base, kind: 'MISSING_PUNCH', proposed: { type: 'CLOCK_IN', occurredAt: at } },
      {
        ...base,
        kind: 'WRONG_TIME',
        proposed: { eventId: randomUUID(), correctedOccurredAt: at },
      },
      { ...base, kind: 'WRONG_ASSIGNMENT', proposed: { assignmentId: randomUUID() } },
      {
        ...base,
        kind: 'WRONG_ASSIGNMENT',
        proposed: { assignmentId: randomUUID(), eventId: randomUUID() },
      },
      { ...base, kind: 'OTHER', proposed: {} },
    ]) {
      expect(attendanceCorrectionCreateSchema.safeParse(body).success).toBe(true);
    }
  });

  it('refuses mismatched proposals, local times, unknown kinds and extra fields', () => {
    for (const body of [
      { ...base, kind: 'MISSING_PUNCH', proposed: { type: 'PRESENCE_CONFIRM', occurredAt: at } },
      {
        ...base,
        kind: 'MISSING_PUNCH',
        proposed: { type: 'CLOCK_IN', occurredAt: '2027-01-04T09:00:00' },
      },
      { ...base, kind: 'WRONG_TIME', proposed: { eventId: 'x', correctedOccurredAt: at } },
      { ...base, kind: 'OTHER', proposed: { note: 'free text belongs in reason' } },
      { ...base, kind: 'MISSING_PUNCH', proposed: {} },
      { ...base, kind: 'VOID', proposed: {} },
      { ...base, kind: 'OTHER', proposed: {}, personId: randomUUID() },
      { ...base, reason: 'shrt', kind: 'OTHER', proposed: {} },
      { ...base, localDate: '2027-02-30', kind: 'OTHER', proposed: {} },
    ]) {
      expect(attendanceCorrectionCreateSchema.safeParse(body).success).toBe(false);
    }
  });

  it('reject needs a version and a reason; list query defaults to SUBMITTED', () => {
    expect(
      attendanceCorrectionRejectSchema.safeParse({ version: 1, reason: 'No evidence' }).success,
    ).toBe(true);
    expect(attendanceCorrectionRejectSchema.safeParse({ version: 1 }).success).toBe(false);
    expect(attendanceCorrectionListQuerySchema.parse({})).toEqual({
      status: 'SUBMITTED',
      limit: 50,
    });
    expect(
      attendanceCorrectionListQuerySchema.safeParse({ from: '2027-01-02', to: '2027-01-01' })
        .success,
    ).toBe(false);
    expect(ATTENDANCE_CORRECTION_OPEN_MAX).toBe(10);
  });

  it('the resource carries the decider for reviewers only (nullable)', () => {
    const r = {
      id: randomUUID(),
      personId: randomUUID(),
      localDate: '2027-01-04',
      kind: 'OTHER',
      proposed: {},
      reason: 'Something else',
      status: 'SUBMITTED',
      version: 1,
      submittedAt: '2027-01-04T15:00:00.000Z',
      withdrawnAt: null,
      decidedAt: null,
      decisionReason: null,
      decidedByUserId: null,
    };
    expect(attendanceCorrectionRequestSchema.safeParse(r).success).toBe(true);
  });
});

describe('Batch 4.6-min A error codes and audit actions', () => {
  it('registers the new codes and actions', () => {
    for (const code of [
      'EXCEPTION_STATE',
      'CORRECTION_REQUEST_STATE',
      'CORRECTION_REQUEST_LIMIT',
      'SELF_APPROVAL',
      'SELF_ENTRY',
    ]) {
      expect(ERROR_CODES).toContain(code);
    }
    for (const action of [
      'attendance.exception.resolved',
      'attendance.exception.dismissed',
      'attendance.exception.reopened',
      'attendance.exception.protected_viewed',
      'attendance.correction_request.protected_viewed',
      'attendance.correction_request.submitted',
      'attendance.correction_request.withdrawn',
      'attendance.correction_request.rejected',
    ]) {
      expect(AUDIT_ACTIONS).toContain(action);
    }
  });
});

describe('review fixes', () => {
  it('cursors must carry a real calendar date (L2)', () => {
    const id = randomUUID();
    const q = { from: '2027-01-01', to: '2027-01-01' };
    expect(
      attendanceExceptionListQuerySchema.safeParse({ ...q, cursor: `2027-02-31.${id}` }).success,
    ).toBe(false);
    expect(
      attendanceCorrectionListQuerySchema.safeParse({ cursor: `2027-13-01.${id}` }).success,
    ).toBe(false);
    expect(
      attendanceCorrectionListQuerySchema.safeParse({ cursor: `2027-02-28.${id}` }).success,
    ).toBe(true);
  });
});
