import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_ALLOCATION_DECISION_BATCH_MAX,
  ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK,
  attendanceAllocationDecisionHistoryQuerySchema,
  attendanceAllocationDecisionRequestSchema,
  attendanceAllocationDecisionResultSchema,
} from './attendance-allocation-decisions.js';
import { ATTENDANCE_ALLOCATION_ROLES } from './attendance-day.js';

/** Phase 4.6C PR-1: allocation-decision request and response shapes (API-CONTRACTS §5b). */
describe('attendance allocation decision contracts', () => {
  const item = (from: string, to: string, extra: Record<string, unknown> = {}) => ({
    startAt: `2026-11-02T${from}:00.000Z`,
    endAt: `2026-11-02T${to}:00.000Z`,
    assignmentId: randomUUID(),
    ...extra,
  });
  const request = (extra: Record<string, unknown> = {}) => ({
    personId: randomUUID(),
    ownerDate: '2026-11-02',
    derivationVersion: 1,
    derivationHash: 'ab'.repeat(32),
    items: [item('12:00', '13:00')],
    reason: 'Covered the front desk (synthetic)',
    ...extra,
  });
  const ok = (v: unknown) => attendanceAllocationDecisionRequestSchema.safeParse(v).success;

  it('the constants and the DECIDED role', () => {
    expect(ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK).toBe(62);
    expect(ATTENDANCE_ALLOCATION_DECISION_BATCH_MAX).toBe(50);
    expect(ATTENDANCE_ALLOCATION_ROLES).toContain('DECIDED');
  });

  it('request: strict, a hash, a version, 1–50 non-overlapping items and a reason', () => {
    expect(ok(request())).toBe(true);
    expect(ok({ ...request(), extra: 1 })).toBe(false);
    expect(ok(request({ derivationHash: 'AB'.repeat(32) }))).toBe(false);
    expect(ok(request({ derivationVersion: 0 }))).toBe(false);
    expect(ok(request({ reason: '   ok   ' }))).toBe(false);
    expect(ok(request({ items: [] }))).toBe(false);
    expect(
      ok(request({ items: Array.from({ length: 51 }, (_, i) => item('12:00', '13:00', { i })) })),
    ).toBe(false);
    expect(ok(request({ items: [item('13:00', '12:00')] }))).toBe(false);
    expect(ok(request({ items: [item('12:00', '13:00'), item('12:30', '14:00')] }))).toBe(false);
    expect(ok(request({ items: [item('12:00', '13:00'), item('13:00', '14:00')] }))).toBe(true);
    expect(ok(request({ items: [{ ...item('12:00', '13:00'), startAt: 'noon' }] }))).toBe(false);
  });

  it('a revocation names the decision it supersedes; each decision is superseded at most once', () => {
    const id = randomUUID();
    expect(ok(request({ items: [item('12:00', '13:00', { assignmentId: null })] }))).toBe(false);
    expect(
      ok(
        request({
          items: [item('12:00', '13:00', { assignmentId: null, supersedesDecisionId: id })],
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        request({
          items: [
            item('12:00', '13:00', { supersedesDecisionId: id }),
            item('14:00', '15:00', { supersedesDecisionId: id.toUpperCase() }),
          ],
        }),
      ),
    ).toBe(false);
  });

  it('result: recomputePending is always true', () => {
    const decision = {
      id: randomUUID(),
      personId: randomUUID(),
      sessionId: randomUUID(),
      ownerDate: '2026-11-02',
      startAt: '2026-11-02T12:00:00.000Z',
      endAt: '2026-11-02T13:00:00.000Z',
      assignmentId: null,
      reason: 'Revoked (synthetic)',
      decidedById: randomUUID(),
      decidedAt: '2026-11-03T12:00:00.000Z',
      supersedesDecisionId: randomUUID(),
      supersededByDecisionId: null,
      current: true,
    };
    const base = { personId: decision.personId, ownerDate: '2026-11-02', decisions: [decision] };
    expect(
      attendanceAllocationDecisionResultSchema.safeParse({ ...base, recomputePending: true })
        .success,
    ).toBe(true);
    expect(
      attendanceAllocationDecisionResultSchema.safeParse({ ...base, recomputePending: false })
        .success,
    ).toBe(false);
  });

  it('history query: from ≤ to, at most 63 dates', () => {
    const q = (from: string, to: string) =>
      attendanceAllocationDecisionHistoryQuerySchema.safeParse({ from, to }).success;
    expect(q('2026-11-01', '2026-11-01')).toBe(true);
    expect(q('2026-11-01', '2027-01-02')).toBe(true);
    expect(q('2026-11-01', '2027-01-03')).toBe(false);
    expect(q('2026-11-02', '2026-11-01')).toBe(false);
  });
});
