import { describe, expect, it } from 'vitest';
import { myScheduleQuerySchema } from './my-schedule.js';
import { notificationListQuerySchema, NOTIFICATION_PAGE_LIMIT } from './notifications.js';
import {
  expectedSegmentsQuerySchema,
  moveFutureDutiesRequestSchema,
  PUBLICATION_WARNING_CODES,
  scheduleResolutionSchema,
  undeliverableSchema,
} from './schedules.js';

const ID = '0196f1a0-0000-7000-8000-000000000001';

describe('Batch 3.5 contracts', () => {
  it('notification list query: optional unread, bounded limit, strict', () => {
    expect(notificationListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(notificationListQuerySchema.parse({ unread: 'true', limit: '20' })).toMatchObject({
      unread: 'true',
      limit: 20,
    });
    expect(
      notificationListQuerySchema.safeParse({ limit: String(NOTIFICATION_PAGE_LIMIT + 1) }).success,
    ).toBe(false);
    expect(notificationListQuerySchema.safeParse({ personId: ID }).success).toBe(false);
  });

  it('my schedule and expected segments: ordered dates, no Person id on /me', () => {
    expect(myScheduleQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-02' }).success).toBe(
      true,
    );
    expect(myScheduleQuerySchema.safeParse({ from: '2026-12-02', to: '2026-12-01' }).success).toBe(
      false,
    );
    expect(
      myScheduleQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-02', personId: ID })
        .success,
    ).toBe(false);
    expect(
      expectedSegmentsQuerySchema.safeParse({ personId: ID, from: '2026-12-01', to: '2026-12-31' })
        .success,
    ).toBe(true);
    expect(
      expectedSegmentsQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-31' }).success,
    ).toBe(false);
  });

  it('UNDELIVERABLE_RECIPIENTS is a publication warning, acknowledged on resolutions and moves', () => {
    expect(PUBLICATION_WARNING_CODES).toContain('UNDELIVERABLE_RECIPIENTS');
    const base = { impactToken: 't', uncovered: { action: 'CANCEL' } };
    expect(
      scheduleResolutionSchema.safeParse({
        ...base,
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      }).success,
    ).toBe(true);
    expect(
      scheduleResolutionSchema.safeParse({ ...base, acknowledgeWarnings: ['SELF_PREPARED'] })
        .success,
    ).toBe(false);
    expect(
      moveFutureDutiesRequestSchema.safeParse({
        version: 1,
        toAssignmentId: ID,
        fromDate: '2026-12-01',
        reason: 'Synthetic',
        previewToken: `mp1.${'A'.repeat(43)}`,
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      }).success,
    ).toBe(true);
  });

  it('undeliverable: count and people, an optional reason, strict', () => {
    expect(
      undeliverableSchema.safeParse({
        count: 1,
        people: [{ personId: ID, displayName: 'Amina Example', reason: 'NO_ACCOUNT' }],
      }).success,
    ).toBe(true);
    expect(
      undeliverableSchema.safeParse({
        count: 1,
        people: [{ personId: ID, displayName: 'Amina Example', email: 'x@example.test' }],
      }).success,
    ).toBe(false);
  });
});
