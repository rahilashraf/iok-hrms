import { z } from 'zod';
import { calendarDateSchema } from './organization.js';
import { wallTimeSchema } from './schedules.js';

/**
 * In-app notifications (Phase 3, Batch 3.5; S21, S38, R5; API-CONTRACTS §6, §9.5; S26).
 *
 * Addressed to the **Person** and read by the account linked to it **at read time**: a new link
 * shows the Person's earlier notices; the previous account sees none any more. The content is
 * built at read time from ids (DATA-MODEL §2.9) and is minimal: kind, local date, local times,
 * program, label and, for coverage, a display name (S20). Never reasons, coverage categories,
 * pay arrangements, qualifications or other people's schedules. The details are returned only
 * while the reader holds `schedules.read` covering their own Person (P35-6).
 */

const isoDateTime = z.iso.datetime({ offset: true });

export const NOTIFICATION_ROUTES = {
  list: '/me/notifications',
  read: (id: string) => `/me/notifications/${id}/read`,
  readAll: '/me/notifications/read-all',
} as const;

export const NOTIFICATION_KINDS = [
  'DUTY_PUBLISHED',
  'DUTY_CHANGED',
  'DUTY_CANCELLED',
  'COVERAGE_ASSIGNED',
  'COVERAGE_RELEASED',
  'DUTY_COVERED',
  /** Defined by DATA-MODEL; not emitted in Batch 3.5 (P35-5). */
  'OVERLAP_REVOKED',
  /** Batch 4.2 (4.2-Q2): device, network, enrollment and organization security notices. */
  'KIOSK_SECURITY_NOTICE',
  /** Batch 4.2 (4.2-Q2): Person-related PIN lockout notices. */
  'KIOSK_PIN_LOCKOUT_NOTICE',
] as const;
export const notificationKindSchema = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof notificationKindSchema>;

/** At most this many notifications per page. */
export const NOTIFICATION_PAGE_LIMIT = 100;
/** S26: read notifications older than this are hidden from the list (never deleted). */
export const NOTIFICATION_READ_RETENTION_DAYS = 180;

export const notificationListQuerySchema = z.strictObject({
  /** `true`: unread only. */
  unread: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(NOTIFICATION_PAGE_LIMIT).default(50),
  cursor: z.string().min(1).max(200).optional(),
});
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

export const notificationDetailsSchema = z
  .object({
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    programName: z.string(),
    label: z.string().nullable(),
    /**
     * `COVERAGE_ASSIGNED`: the holder covered for; `DUTY_COVERED`: the substitutes. Display
     * names only, while that coverage is still confirmed; null when withheld (P35-7).
     */
    people: z.array(z.string().nullable()),
  })
  .strict();

/**
 * Batch 4.2 (4.2-Q2): a kiosk security notice, built at read time from the security event and the
 * reader's CURRENT authority (`kiosks.manage` or `attendance.manage_pins` organization-wide, with
 * age protection for the Person's name). Never a PIN, code, token, key, or failure detail.
 */
export const kioskSecurityNoticeDetailsSchema = z
  .object({
    eventType: z.enum([
      'ENROLLMENT_IP_LIMIT',
      'ENROLLMENT_GLOBAL_LIMIT',
      'DEVICE_THROTTLED',
      'DEVICE_REFUSAL_SPIKE',
      'PERSON_DEVICE_LOCKED',
      'PERSON_REPEATED_DEVICE_LOCKS',
      'PERSON_LOCKED',
      'ORGANIZATION_FAILURE_THRESHOLD',
      'NETWORK_UNEXPECTED',
    ]),
    occurredAt: isoDateTime,
    deviceName: z.string().nullable(),
    /** Null when the reader may not see the Person (age protection) or none is involved. */
    personName: z.string().nullable(),
  })
  .strict();
export type KioskSecurityNoticeDetails = z.infer<typeof kioskSecurityNoticeDetailsSchema>;

export const notificationSchema = z
  .object({
    id: z.uuid(),
    kind: notificationKindSchema,
    createdAt: isoDateTime,
    readAt: isoDateTime.nullable(),
    /** Null when the reader no longer holds `schedules.read` covering their own Person. */
    details: notificationDetailsSchema.nullable(),
    /** Batch 4.2: kiosk security notice content (null for schedule notices or when withheld). */
    security: kioskSecurityNoticeDetailsSchema.nullable(),
    detailsWithheld: z.boolean(),
    /** Where to look: the caller's own schedule for that day (never a manager route). */
    link: z
      .object({
        kind: z.literal('MY_SCHEDULE'),
        from: calendarDateSchema,
        to: calendarDateSchema,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type Notification = z.infer<typeof notificationSchema>;

export const notificationListResponseSchema = z
  .object({
    items: z.array(notificationSchema),
    nextCursor: z.string().nullable(),
    unreadCount: z.number().int().min(0),
  })
  .strict();
export type NotificationListResponse = z.infer<typeof notificationListResponseSchema>;

export const readAllNotificationsResponseSchema = z
  .object({ marked: z.number().int().min(0), unreadCount: z.number().int().min(0) })
  .strict();
export type ReadAllNotificationsResponse = z.infer<typeof readAllNotificationsResponseSchema>;
