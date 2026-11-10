import { describe, expect, it } from 'vitest';
import { PERMISSION_DEPENDENCIES, unmetPermissionDependencies } from './permissions.js';
import {
  bulkOccurrencesRequestSchema,
  cancelOccurrenceRequestSchema,
  createOccurrenceRequestSchema,
  createTemplateRequestSchema,
  occurrenceListQuerySchema,
  putTimetableRequestSchema,
  SCHEDULE_BULK_LIMIT,
  SCHEDULE_CANCELLATION_CATEGORIES,
  SLOT_HOLDER_LIMIT,
  TIMETABLE_CELL_LIMIT,
  timetableQuerySchema,
  updateOccurrenceRequestSchema,
} from './schedules.js';

const assignmentId = '0196f1a0-0000-7000-8000-000000000001';

describe('scheduling contracts (Batch 3.1A)', () => {
  it('accepts a weekly template and applies defaults', () => {
    const parsed = createTemplateRequestSchema.parse({
      assignmentId,
      weekdays: [1, 2, 3, 4, 5],
      startDate: '2026-11-02',
      localStartTime: '08:30',
      localEndTime: '15:30',
    });
    expect(parsed.intervalWeeks).toBe(1);
    expect(parsed.endDayOffset).toBe(0);
  });

  it('SA13: local fields only; an offset or instant from the client is refused', () => {
    const base = {
      assignmentId,
      localDate: '2026-11-02',
      localStartTime: '08:30',
      localEndTime: '15:30',
      reason: 'Extra duty',
    };
    expect(createOccurrenceRequestSchema.safeParse(base).success).toBe(true);
    expect(
      createOccurrenceRequestSchema.safeParse({ ...base, startAt: '2026-11-02T13:30:00Z' }).success,
    ).toBe(false);
    expect(createOccurrenceRequestSchema.safeParse({ ...base, utcOffset: '-05:00' }).success).toBe(
      false,
    );
    expect(
      createOccurrenceRequestSchema.safeParse({ ...base, localStartTime: '08:30-05:00' }).success,
    ).toBe(false);
    expect(
      createOccurrenceRequestSchema.safeParse({ ...base, localStartTime: '24:00' }).success,
    ).toBe(false);
  });

  it('validates weekdays, intervals, overnight flag and date order', () => {
    const t = {
      assignmentId,
      weekdays: [1],
      startDate: '2026-11-02',
      localStartTime: '22:00',
      localEndTime: '06:00',
      endDayOffset: 1,
    };
    expect(createTemplateRequestSchema.safeParse(t).success).toBe(true);
    expect(createTemplateRequestSchema.safeParse({ ...t, weekdays: [] }).success).toBe(false);
    expect(createTemplateRequestSchema.safeParse({ ...t, weekdays: [1, 1] }).success).toBe(false);
    expect(createTemplateRequestSchema.safeParse({ ...t, weekdays: [0] }).success).toBe(false);
    expect(createTemplateRequestSchema.safeParse({ ...t, intervalWeeks: 5 }).success).toBe(false);
    expect(createTemplateRequestSchema.safeParse({ ...t, endDayOffset: 2 }).success).toBe(false);
    expect(createTemplateRequestSchema.safeParse({ ...t, endDate: '2026-11-01' }).success).toBe(
      false,
    );
  });

  it('limits bulk creation to 200 items (S23)', () => {
    const item = { localDate: '2026-11-02', localStartTime: '05:30', localEndTime: '06:15' };
    const ok = {
      assignmentId,
      reason: 'Fajr list',
      items: Array.from({ length: SCHEDULE_BULK_LIMIT }, () => item),
    };
    expect(bulkOccurrencesRequestSchema.safeParse(ok).success).toBe(true);
    expect(
      bulkOccurrencesRequestSchema.safeParse({ ...ok, items: [...ok.items, item] }).success,
    ).toBe(false);
    expect(bulkOccurrencesRequestSchema.safeParse({ ...ok, items: [] }).success).toBe(false);
  });

  it('requires a version and a reason for edits', () => {
    expect(updateOccurrenceRequestSchema.safeParse({ version: 1, reason: 'x' }).success).toBe(true);
    expect(updateOccurrenceRequestSchema.safeParse({ reason: 'x' }).success).toBe(false);
    expect(updateOccurrenceRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('list queries need an ordered range and a bounded page size', () => {
    expect(occurrenceListQuerySchema.parse({ from: '2026-11-01', to: '2026-11-30' }).limit).toBe(
      200,
    );
    expect(
      occurrenceListQuerySchema.safeParse({ from: '2026-11-30', to: '2026-11-01' }).success,
    ).toBe(false);
    expect(
      occurrenceListQuerySchema.safeParse({ from: '2026-11-01', to: '2026-11-30', limit: '501' })
        .success,
    ).toBe(false);
  });

  it('schedules.manage requires schedules.read and workforce.read (B13-4 mechanism)', () => {
    expect(PERMISSION_DEPENDENCIES['schedules.manage']).toEqual([
      'schedules.read',
      'workforce.read',
    ]);
    expect(unmetPermissionDependencies(['schedules.manage', 'schedules.read'])).toEqual([
      { permission: 'schedules.manage', requires: ['workforce.read'] },
    ]);
    expect(
      unmetPermissionDependencies(['schedules.manage', 'schedules.read', 'workforce.read']),
    ).toEqual([]);
  });
  it('requires a structured cancellation category (D2) and accepts an explicit backfill (D5)', () => {
    const cancel = { version: 1, reason: 'Synthetic' };
    expect(cancelOccurrenceRequestSchema.safeParse(cancel).success).toBe(false);
    for (const reasonCategory of SCHEDULE_CANCELLATION_CATEGORIES) {
      expect(cancelOccurrenceRequestSchema.safeParse({ ...cancel, reasonCategory }).success).toBe(
        true,
      );
    }
    expect(
      cancelOccurrenceRequestSchema.safeParse({ ...cancel, reasonCategory: 'HOLIDAY' }).success,
    ).toBe(false);
    expect(SCHEDULE_CANCELLATION_CATEGORIES).toEqual([
      'ILLNESS',
      'ABSENCE',
      'SCHEDULE_CHANGE',
      'PROGRAM_CHANGE',
      'ASSIGNMENT_ENDED',
      'ENTERED_IN_ERROR',
      'OTHER',
    ]);
    const duty = {
      assignmentId: '0193c000-0000-7000-8000-000000000001',
      localDate: '2026-11-02',
      localStartTime: '09:00',
      localEndTime: '10:00',
      reason: 'Synthetic',
    };
    expect(createOccurrenceRequestSchema.safeParse({ ...duty, backfill: true }).success).toBe(true);
    expect(createOccurrenceRequestSchema.safeParse({ ...duty, backfill: 'yes' }).success).toBe(
      false,
    );
  });
  it('shapes the Salah timetable (Batch 3.1B, R13.5)', () => {
    const programId = '0193c000-0000-7000-8000-000000000001';
    const holder = { assignmentId: '0193c000-0000-7000-8000-000000000002' };
    const base = { programId, from: '2026-11-10', to: '2026-12-10', reason: 'Ramadan timetable' };
    const cell = {
      localDate: '2026-11-12',
      seriesKey: 'salah:dhuhr',
      localStartTime: '13:15',
      localEndTime: '13:45',
      holders: [holder],
    };
    const parsed = putTimetableRequestSchema.parse({ ...base, cells: [cell] });
    expect(parsed.cells[0]).toMatchObject({ congregationKey: 'main', holders: [holder] });
    expect(
      putTimetableRequestSchema.parse({ ...base, cells: [{ ...cell, holders: undefined }] })
        .cells[0]?.holders,
    ).toEqual([]);
    for (const bad of [
      { ...cell, seriesKey: 'Salah Dhuhr' },
      { ...cell, congregationKey: 'Main Hall' },
      { ...cell, holders: [{ ...holder, localStartTime: '13:15' }] },
      { ...cell, holders: Array.from({ length: SLOT_HOLDER_LIMIT + 1 }, () => holder) },
      { ...cell, extra: true },
    ]) {
      expect(putTimetableRequestSchema.safeParse({ ...base, cells: [bad] }).success).toBe(false);
    }
    expect(
      putTimetableRequestSchema.safeParse({
        ...base,
        cells: Array.from({ length: TIMETABLE_CELL_LIMIT }, () => cell),
      }).success,
    ).toBe(true);
    expect(
      putTimetableRequestSchema.safeParse({
        ...base,
        cells: Array.from({ length: TIMETABLE_CELL_LIMIT + 1 }, () => cell),
      }).success,
    ).toBe(false);
    expect(
      putTimetableRequestSchema.safeParse({ ...base, to: '2026-11-01', cells: [] }).success,
    ).toBe(false);
    expect(putTimetableRequestSchema.safeParse({ ...base, cells: [], reason: '' }).success).toBe(
      false,
    );
    expect(
      timetableQuerySchema.parse({
        programId,
        from: '2026-11-10',
        to: '2026-11-17',
        seriesKeys: 'salah:fajr,salah:jumuah',
      }).seriesKeys,
    ).toEqual(['salah:fajr', 'salah:jumuah']);
    expect(
      timetableQuerySchema.safeParse({
        programId,
        from: '2026-11-10',
        to: '2026-11-17',
        seriesKeys: 'Fajr',
      }).success,
    ).toBe(false);
  });
});
