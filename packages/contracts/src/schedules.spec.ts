import { describe, expect, it } from 'vitest';
import { PERMISSION_DEPENDENCIES, unmetPermissionDependencies } from './permissions.js';
import {
  bulkOccurrencesRequestSchema,
  cancelOccurrenceRequestSchema,
  createOccurrenceRequestSchema,
  createOverlapAuthorizationRequestSchema,
  createTemplateRequestSchema,
  discardChangeRequestSchema,
  occurrenceListQuerySchema,
  OVERLAP_ONE_TIME_LIMIT,
  overlapListQuerySchema,
  overlapSchema,
  PUBLICATION_PROBLEM_CODES,
  PUBLICATION_WARNING_CODES,
  publicationPreviewQuerySchema,
  publicationSchema,
  publishRequestSchema,
  putTimetableRequestSchema,
  revokeOverlapAuthorizationRequestSchema,
  SCHEDULE_BULK_LIMIT,
  SCHEDULE_CANCELLATION_CATEGORIES,
  scheduleImpactQuerySchema,
  scheduleResolutionSchema,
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

describe('publication and workforce impact contracts (Batch 3.2)', () => {
  const programId = '0196f1a0-0000-7000-8000-000000000002';

  const previewToken = `pp1.${'A'.repeat(43)}`;

  it('publish: program, an ordered range and the preview token; narrowing, acknowledgements and exclusion are optional', () => {
    expect(
      publishRequestSchema.safeParse({
        programId,
        from: '2026-12-01',
        to: '2026-12-07',
        previewToken,
      }).success,
    ).toBe(true);
    expect(
      publishRequestSchema.safeParse({
        programId,
        from: '2026-12-07',
        to: '2026-12-01',
        previewToken,
      }).success,
    ).toBe(false);
    expect(
      publishRequestSchema.safeParse({
        programId,
        from: '2026-12-01',
        to: '2026-12-01',
        previewToken,
        occurrenceIds: [assignmentId],
        acknowledgeWarnings: ['SELF_PREPARED', 'STARTED_DUTY_CHANGE'],
        excludeSelfInvolved: true,
      }).success,
    ).toBe(true);
    // Batch 3.5 (R5.2): UNDELIVERABLE_RECIPIENTS is now an acknowledgeable warning.
    expect(
      publishRequestSchema.safeParse({
        programId,
        from: '2026-12-01',
        to: '2026-12-01',
        previewToken,
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      }).success,
    ).toBe(true);
    // Batch 3.6 (G7): the preview token is required and has an exact shape (Batch 4.5B-1: the
    // two-MAC `pp2` form; `pp1` is still well-formed input and simply never matches).
    for (const token of [
      undefined,
      '',
      'pp1.short',
      `pp2.${'A'.repeat(43)}`,
      `pp2.${'A'.repeat(43)}.${'A'.repeat(42)}`,
      `pp1.${'A'.repeat(42)}+`,
    ]) {
      expect(
        publishRequestSchema.safeParse({
          programId,
          from: '2026-12-01',
          to: '2026-12-01',
          ...(token === undefined ? {} : { previewToken: token }),
        }).success,
      ).toBe(false);
    }
    // Unknown warnings, empty narrowing and extra fields are refused.
    for (const extra of [
      { acknowledgeWarnings: ['NOT_A_WARNING'] },
      { occurrenceIds: [] },
      { publishedRevision: 3 },
    ]) {
      expect(
        publishRequestSchema.safeParse({
          programId,
          from: '2026-12-01',
          to: '2026-12-01',
          previewToken,
          ...extra,
        }).success,
      ).toBe(false);
    }
    expect(
      publicationPreviewQuerySchema.safeParse({ programId, from: '2026-12-01', to: '2026-12-01' })
        .success,
    ).toBe(true);
  });

  it('a publication states its coverage and visible remainder (P32-1 acceptance)', () => {
    const base = {
      id: assignmentId,
      kind: 'MANUAL',
      programId,
      from: '2026-12-01',
      to: '2026-12-01',
      narrowed: false,
      excludedSelfInvolved: false,
      warningsAcknowledged: [],
      eligibilityEnforcement: 'NOT_ACTIVE',
      itemCount: 0,
      items: [],
      publishedById: assignmentId,
      publishedAt: '2026-12-01T12:00:00.000Z',
      remainingPending: 0,
      // Batch 3.5 (R5.2): every publication states its undeliverable recipients.
      undeliverable: { count: 0, people: [] },
    };
    expect(
      publicationSchema.safeParse({ ...base, coverage: 'AUTHORIZED_ITEMS_ONLY' }).success,
    ).toBe(true);
    const { undeliverable: _u, ...withoutUndeliverable } = base;
    expect(
      publicationSchema.safeParse({ ...withoutUndeliverable, coverage: 'AUTHORIZED_ITEMS_ONLY' })
        .success,
    ).toBe(false);
    expect(publicationSchema.safeParse({ ...base, coverage: 'COMPLETE' }).success).toBe(false);
    expect(publicationSchema.safeParse(base).success).toBe(false);
  });

  it('blocking codes and warning codes are the approved 3.2 sets plus Batch 3.3, 3.4A, 3.4B and 3.5 (W, P33-3, P33-4, R3, R11, R12, S13, R5.2)', () => {
    expect(PUBLICATION_PROBLEM_CODES).toEqual([
      'SELF_INVOLVED',
      'PUBLISHED_OVERLAP',
      'NOT_PENDING',
      'OVERLAP_UNAUTHORIZED',
      'SAFEGUARDING_REQUIREMENT_UNMET',
      'REQUIREMENT_UNCLASSIFIED',
      'COVERAGE_REQUIREMENT_NOT_RELEASED',
      'NOT_ELIGIBLE_SUBSTITUTE',
    ]);
    expect(PUBLICATION_WARNING_CODES).toEqual([
      'SELF_PREPARED',
      'STARTED_DUTY_CHANGE',
      'OVERLAP_DIFFERENT_LOCATIONS',
      'ELIGIBILITY_ADVISORY_UNMET',
      'QUALIFICATION_EXPIRING',
      'POSITION_DIFFERENT',
      // Batch 3.5 (R5.2).
      'UNDELIVERABLE_RECIPIENTS',
      // Batch 4.5B-1 (P4-D20 B, Q8).
      'ATTENDANCE_EVIDENCE_AFFECTED',
    ]);
  });

  it('discard-change: a version; an exception needs a reason (S24)', () => {
    expect(discardChangeRequestSchema.safeParse({ version: 2 }).success).toBe(true);
    expect(discardChangeRequestSchema.safeParse({ version: 2, exception: true }).success).toBe(
      false,
    );
    expect(
      discardChangeRequestSchema.safeParse({ version: 2, exception: true, reason: 'Late fix' })
        .success,
    ).toBe(true);
  });

  it('scheduleResolution: a token, the 3.2 actions and (Batch 3.4B, R4.3) the coverage options', () => {
    expect(
      scheduleResolutionSchema.safeParse({ impactToken: 't', uncovered: { action: 'CANCEL' } })
        .success,
    ).toBe(true);
    expect(
      scheduleResolutionSchema.safeParse({
        impactToken: 't',
        uncovered: { action: 'REASSIGN', toAssignmentId: assignmentId },
        transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
        slotDuties: { action: 'CANCEL' },
      }).success,
    ).toBe(true);
    for (const good of [
      { impactToken: 't', fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' } },
      { impactToken: 't', fullyCovered: { action: 'CANCEL' } },
      { impactToken: 't', providedCoverage: { action: 'RELEASE' } },
      {
        impactToken: 't',
        providedCoverage: { action: 'REASSIGN_COVERAGE', toAssignmentId: assignmentId },
      },
      {
        impactToken: 't',
        partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: { action: 'CANCEL' } },
      },
    ]) {
      expect(scheduleResolutionSchema.safeParse(good).success).toBe(true);
    }
    for (const bad of [
      { uncovered: { action: 'CANCEL' } },
      { impactToken: 't', uncovered: { action: 'REASSIGN' } },
      { impactToken: 't', uncovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' } },
      { impactToken: 't', fullyCovered: { action: 'REASSIGN', toAssignmentId: assignmentId } },
      { impactToken: 't', providedCoverage: { action: 'REASSIGN_COVERAGE' } },
      { impactToken: 't', partlyCovered: { covered: 'CANCEL', uncovered: { action: 'CANCEL' } } },
      { impactToken: 't', partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE' } },
      // Batch 3.5 (P35-11): only UNDELIVERABLE_RECIPIENTS may be acknowledged here.
      { impactToken: 't', acknowledgeWarnings: ['SELF_PREPARED'] },
    ]) {
      expect(scheduleResolutionSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      scheduleResolutionSchema.safeParse({
        impactToken: 't',
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      }).success,
    ).toBe(true);
  });

  it('impact preview query: END and START_LATER need a date, TRANSFER a program', () => {
    expect(scheduleImpactQuerySchema.safeParse({ change: 'CANCEL' }).success).toBe(true);
    expect(scheduleImpactQuerySchema.safeParse({ change: 'END' }).success).toBe(false);
    expect(scheduleImpactQuerySchema.safeParse({ change: 'END', date: '2026-12-01' }).success).toBe(
      true,
    );
    expect(scheduleImpactQuerySchema.safeParse({ change: 'TRANSFER' }).success).toBe(false);
    expect(
      scheduleImpactQuerySchema.safeParse({ change: 'TRANSFER', toProgramId: programId }).success,
    ).toBe(true);
  });

  it('schedules.publish requires schedules.read', () => {
    expect(PERMISSION_DEPENDENCIES['schedules.publish']).toEqual(['schedules.read']);
    expect(unmetPermissionDependencies(['schedules.publish'])).toEqual([
      { permission: 'schedules.publish', requires: ['schedules.read'] },
    ]);
  });
});

describe('overlap contracts (Batch 3.3)', () => {
  const ids = {
    personId: '0196f1a0-0000-7000-8000-000000000001',
    assignmentAId: '0196f1a0-0000-7000-8000-000000000002',
    assignmentBId: '0196f1a0-0000-7000-8000-000000000003',
  };
  const base = { ...ids, compatibilityStatement: 'Same room', reason: 'Synthetic' };
  const dutyId = (n: number) => `0196f1a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const ok = (v: unknown) => createOverlapAuthorizationRequestSchema.safeParse(v).success;

  it('kinds carry exactly their own fields (S10, O1)', () => {
    expect(ok({ ...base, kind: 'STANDING' })).toBe(true);
    expect(ok({ ...base, kind: 'STANDING', validFrom: '2027-01-01' })).toBe(true);
    expect(ok({ ...base, kind: 'STANDING', validTo: '2027-01-01' })).toBe(false);
    expect(ok({ ...base, kind: 'TEMPORARY', validFrom: '2027-01-01' })).toBe(false);
    expect(ok({ ...base, kind: 'TEMPORARY', validFrom: '2027-01-02', validTo: '2027-01-01' })).toBe(
      false,
    );
    expect(ok({ ...base, kind: 'TEMPORARY', validFrom: '2027-01-01', validTo: '2027-01-01' })).toBe(
      true,
    );
    expect(ok({ ...base, kind: 'ONE_TIME', occurrenceIds: [dutyId(1), dutyId(2)] })).toBe(true);
    expect(ok({ ...base, kind: 'ONE_TIME', occurrenceIds: [dutyId(1)] })).toBe(false);
    expect(
      ok({
        ...base,
        kind: 'ONE_TIME',
        occurrenceIds: Array.from({ length: OVERLAP_ONE_TIME_LIMIT + 1 }, (_, i) => dutyId(i + 1)),
      }),
    ).toBe(false);
    expect(
      ok({
        ...base,
        kind: 'ONE_TIME',
        occurrenceIds: [dutyId(1), dutyId(2)],
        validFrom: '2027-01-01',
      }),
    ).toBe(false);
    expect(ok({ ...base, kind: 'STANDING', occurrenceIds: [dutyId(1), dutyId(2)] })).toBe(false);
  });

  it('refuses the same assignment twice, blank text and unknown fields', () => {
    expect(ok({ ...base, kind: 'STANDING', assignmentBId: ids.assignmentAId })).toBe(false);
    expect(ok({ ...base, kind: 'STANDING', reason: '   ' })).toBe(false);
    expect(ok({ ...base, kind: 'STANDING', compatibilityStatement: '' })).toBe(false);
    expect(ok({ ...base, kind: 'STANDING', approverScope: 'ORGANIZATION' })).toBe(false);
    expect(revokeOverlapAuthorizationRequestSchema.safeParse({ version: 1 }).success).toBe(false);
    expect(
      revokeOverlapAuthorizationRequestSchema.safeParse({ version: 1, reason: 'Synthetic' })
        .success,
    ).toBe(true);
  });

  it('a BUSY side carries nothing but the marker (S29, O3)', () => {
    const busy = { visibility: 'BUSY', label: 'leak' };
    const overlap = {
      personId: ids.personId,
      view: 'WORKING',
      status: 'UNAUTHORIZED',
      overlapStartAt: '2027-01-01T10:00:00.000Z',
      overlapEndAt: '2027-01-01T11:00:00.000Z',
      a: busy,
      b: busy,
      differentLocations: null,
      authorizationId: null,
    };
    expect(overlapSchema.safeParse(overlap).success).toBe(false);
    expect(
      overlapSchema.safeParse({ ...overlap, a: { visibility: 'BUSY' }, b: { visibility: 'BUSY' } })
        .success,
    ).toBe(true);
  });

  it('list queries default to the working view and bound the page', () => {
    const q = overlapListQuerySchema.parse({ from: '2027-01-01', to: '2027-01-07' });
    expect(q).toMatchObject({ view: 'WORKING', limit: 100 });
    expect(
      overlapListQuerySchema.safeParse({ from: '2027-01-01', to: '2027-01-07', limit: 501 })
        .success,
    ).toBe(false);
    expect(overlapListQuerySchema.safeParse({ from: '2027-01-07', to: '2027-01-01' }).success).toBe(
      false,
    );
  });
});
