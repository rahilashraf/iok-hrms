import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_APPROVAL_BATCH_MAX,
  attendanceApprovalListItemSchema,
  attendanceApprovalListQuerySchema,
  attendanceApprovalRejectSchema,
  attendanceApprovalReopenSchema,
  attendanceApprovalRequestSchema,
} from './attendance-approvals.js';

/** Batch 4.6B PR-1: approval request and query shapes (API-CONTRACTS §9). */
describe('attendance approval contracts', () => {
  const hash = 'a1'.repeat(32);
  const item = (extra: Record<string, unknown> = {}) => ({
    personId: randomUUID(),
    date: '2026-11-02',
    assignmentId: randomUUID(),
    derivationHash: hash,
    ...extra,
  });

  it('approve: 1–100 unique items bound to a 64-hex hash; an optional override reason', () => {
    expect(attendanceApprovalRequestSchema.safeParse({ items: [item()] }).success).toBe(true);
    expect(
      attendanceApprovalRequestSchema.safeParse({
        items: [item({ separationOverride: { reason: 'Only approver on duty' } })],
      }).success,
    ).toBe(true);
    expect(attendanceApprovalRequestSchema.safeParse({ items: [] }).success).toBe(false);
    expect(
      attendanceApprovalRequestSchema.safeParse({
        items: Array.from({ length: ATTENDANCE_APPROVAL_BATCH_MAX + 1 }, () => item()),
      }).success,
    ).toBe(false);
    for (const derivationHash of ['A1'.repeat(32), 'a1'.repeat(31), 'zz'.repeat(32)]) {
      expect(
        attendanceApprovalRequestSchema.safeParse({ items: [item({ derivationHash })] }).success,
      ).toBe(false);
    }
    // The same assignment-day twice (case-insensitive ids) is refused.
    const one = item();
    expect(
      attendanceApprovalRequestSchema.safeParse({
        items: [one, { ...one, personId: one.personId.toUpperCase() }],
      }).success,
    ).toBe(false);
    // Unknown keys and a blank override reason are refused.
    expect(attendanceApprovalRequestSchema.safeParse({ items: [item({ x: 1 })] }).success).toBe(
      false,
    );
    expect(
      attendanceApprovalRequestSchema.safeParse({
        items: [item({ separationOverride: { reason: '   ' } })],
      }).success,
    ).toBe(false);
  });

  it('reject: a reason is required; no override', () => {
    expect(attendanceApprovalRejectSchema.safeParse({ items: [item()] }).success).toBe(false);
    expect(
      attendanceApprovalRejectSchema.safeParse({ items: [item()], reason: 'Hours do not match' })
        .success,
    ).toBe(true);
    expect(
      attendanceApprovalRejectSchema.safeParse({
        items: [item({ separationOverride: { reason: 'Only approver on duty' } })],
        reason: 'Hours do not match',
      }).success,
    ).toBe(false);
  });

  it('reopen: a version and a reason', () => {
    expect(
      attendanceApprovalReopenSchema.safeParse({ version: 2, reason: 'Look again' }).success,
    ).toBe(true);
    expect(
      attendanceApprovalReopenSchema.safeParse({ version: 0, reason: 'Look again' }).success,
    ).toBe(false);
    expect(attendanceApprovalReopenSchema.safeParse({ version: 2 }).success).toBe(false);
  });

  it('list: an ordered range of at most 31 days and a well-formed keyset cursor', () => {
    expect(
      attendanceApprovalListQuerySchema.parse({ from: '2026-11-01', to: '2026-12-01' }).limit,
    ).toBe(50);
    expect(
      attendanceApprovalListQuerySchema.safeParse({ from: '2026-11-01', to: '2026-12-02' }).success,
    ).toBe(false);
    expect(
      attendanceApprovalListQuerySchema.safeParse({ from: '2026-11-02', to: '2026-11-01' }).success,
    ).toBe(false);
    const cursor = `2026-11-03.${randomUUID()}.${randomUUID()}`;
    expect(
      attendanceApprovalListQuerySchema.safeParse({ from: '2026-11-01', to: '2026-11-05', cursor })
        .success,
    ).toBe(true);
    for (const bad of ['2026-13-03.x.y', `2026-02-30.${randomUUID()}.${randomUUID()}`, 'abc']) {
      expect(
        attendanceApprovalListQuerySchema.safeParse({
          from: '2026-11-01',
          to: '2026-11-05',
          cursor: bad,
        }).success,
      ).toBe(false);
    }
  });

  it('list item: `recomputePending` and `settled` are required (Owner decision 5)', () => {
    const listItem = {
      personId: randomUUID(),
      date: '2026-11-02',
      assignmentId: randomUUID(),
      programId: null,
      derivationState: 'FULL',
      derivationHash: hash,
      approvalStatus: 'PENDING',
      approval: null,
      recomputePending: false,
      settled: false,
    };
    expect(attendanceApprovalListItemSchema.safeParse(listItem).success).toBe(true);
    const { settled: _s, ...noSettled } = listItem;
    expect(attendanceApprovalListItemSchema.safeParse(noSettled).success).toBe(false);
    const { recomputePending: _r, ...noPending } = listItem;
    expect(attendanceApprovalListItemSchema.safeParse(noPending).success).toBe(false);
  });
});
