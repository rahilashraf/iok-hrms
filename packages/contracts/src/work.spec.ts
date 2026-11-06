import { describe, expect, it } from 'vitest';
import {
  assignmentListQuerySchema,
  assignmentSchema,
  createAssignmentRequestSchema,
  createEngagementRequestSchema,
  endRecordRequestSchema,
  engagementSchema,
  EXCLUDED_FIELD_NAMES,
  TIER_2_FIELD_NAMES,
  updateAssignmentRequestSchema,
  updateEngagementRequestSchema,
} from './index.js';

const id = '00000000-0000-4000-8000-000000000001';

function keys(schema: { shape?: Record<string, unknown> }): string[] {
  return Object.keys(schema.shape ?? {});
}

describe('engagement contracts (P15, P17, D5)', () => {
  it('accepts paid kinds with an optional employer and category', () => {
    expect(
      createEngagementRequestSchema.safeParse({
        kind: 'EMPLOYMENT',
        employmentCategory: 'FULL_TIME',
        startDate: '2026-09-01',
      }).success,
    ).toBe(true);
    expect(
      createEngagementRequestSchema.safeParse({
        kind: 'TEMPORARY_PAID',
        legalEmployerId: id,
        startDate: '2026-09-01',
        endDate: '2026-09-01',
      }).success,
    ).toBe(true);
  });

  it('refuses an employer or a category on a volunteer engagement', () => {
    expect(
      createEngagementRequestSchema.safeParse({
        kind: 'VOLUNTEER',
        legalEmployerId: id,
        startDate: '2026-09-01',
      }).success,
    ).toBe(false);
    expect(
      createEngagementRequestSchema.safeParse({
        kind: 'VOLUNTEER',
        employmentCategory: 'CASUAL',
        startDate: '2026-09-01',
      }).success,
    ).toBe(false);
  });

  it('refuses invalid kinds, dates, unknown fields and pay data', () => {
    for (const body of [
      { kind: 'CONTRACTOR', startDate: '2026-09-01' },
      { kind: 'EMPLOYMENT', startDate: '2026-02-30' },
      { kind: 'EMPLOYMENT', startDate: '2026-09-01', endDate: '2026-08-31' },
      { kind: 'EMPLOYMENT', startDate: '2026-09-01T00:00:00Z' },
      { kind: 'EMPLOYMENT', startDate: '2026-09-01', hourlyRate: 20 },
      { kind: 'EMPLOYMENT', startDate: '2026-09-01', concurrentEngagementJustification: 'x' },
    ]) {
      expect(createEngagementRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
  });

  it('corrections need a reason and never change kind or employer', () => {
    expect(
      updateEngagementRequestSchema.safeParse({ version: 1, startDate: '2026-09-01' }).success,
    ).toBe(false);
    expect(
      updateEngagementRequestSchema.safeParse({ version: 1, kind: 'VOLUNTEER', reason: 'x' })
        .success,
    ).toBe(false);
    expect(
      updateEngagementRequestSchema.safeParse({ version: 1, legalEmployerId: id, reason: 'x' })
        .success,
    ).toBe(false);
    expect(
      updateEngagementRequestSchema.safeParse({ version: 1, endDate: null, reason: 'Reinstated' })
        .success,
    ).toBe(true);
  });

  it('ending needs a P18 category and a reason', () => {
    expect(
      endRecordRequestSchema.safeParse({
        version: 1,
        endDate: '2026-12-31',
        endReasonCategory: 'RESIGNED',
        reason: 'Left',
      }).success,
    ).toBe(true);
    expect(
      endRecordRequestSchema.safeParse({
        version: 1,
        endDate: '2026-12-31',
        endReasonCategory: 'FIRED',
        reason: 'x',
      }).success,
    ).toBe(false);
    expect(
      endRecordRequestSchema.safeParse({ version: 1, endDate: '2026-12-31', reason: 'x' }).success,
    ).toBe(false);
  });
});

describe('assignment contracts (P20)', () => {
  it('always requires a program and a position', () => {
    const base = { positionId: id, programId: id, startDate: '2026-09-01' };
    expect(createAssignmentRequestSchema.parse(base)).toMatchObject({ kind: 'REGULAR' });
    expect(createAssignmentRequestSchema.safeParse({ ...base, programId: undefined }).success).toBe(
      false,
    );
    expect(createAssignmentRequestSchema.safeParse({ ...base, programId: null }).success).toBe(
      false,
    );
    expect(
      createAssignmentRequestSchema.safeParse({ ...base, positionId: undefined }).success,
    ).toBe(false);
    expect(createAssignmentRequestSchema.safeParse({ ...base, departmentId: id }).success).toBe(
      false,
    );
    expect(createAssignmentRequestSchema.safeParse({ ...base, kind: 'SUPPLY_POOL' }).success).toBe(
      true,
    );
  });

  it('a correction can never clear the program', () => {
    expect(
      updateAssignmentRequestSchema.safeParse({ version: 1, programId: null, reason: 'x' }).success,
    ).toBe(false);
    expect(
      updateAssignmentRequestSchema.safeParse({ version: 1, programId: id, reason: 'Transfer' })
        .success,
    ).toBe(true);
  });

  it('accepts supervisedByMe (Batch 2.7) as true or false only, and bounds the page size', () => {
    expect(assignmentListQuerySchema.parse({})).toMatchObject({ phase: 'current', pageSize: 25 });
    expect(assignmentListQuerySchema.parse({})).not.toHaveProperty('supervisedByMe');
    expect(assignmentListQuerySchema.safeParse({ supervisedByMe: 'true' }).success).toBe(true);
    expect(assignmentListQuerySchema.safeParse({ supervisedByMe: 'false' }).success).toBe(true);
    expect(assignmentListQuerySchema.safeParse({ supervisedByMe: 'yes' }).success).toBe(false);
    expect(assignmentListQuerySchema.safeParse({ supervisedByMe: '1' }).success).toBe(false);
    expect(assignmentListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false);
  });

  it('responses carry no tier-2, excluded or pay fields', () => {
    const names = [...keys(engagementSchema), ...keys(assignmentSchema)];
    for (const field of [
      ...TIER_2_FIELD_NAMES,
      ...EXCLUDED_FIELD_NAMES,
      'rate',
      'salary',
      'pay',
      'hours',
    ]) {
      expect(
        names.some((n) => n.toLowerCase() === field.toLowerCase()),
        field,
      ).toBe(false);
    }
  });
});
