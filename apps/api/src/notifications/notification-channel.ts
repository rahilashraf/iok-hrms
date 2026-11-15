import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import type { PlannedNotice } from './notices.js';

type Tx = Prisma.TransactionClient;

/**
 * The delivery seam (ARCHITECTURE §13; S21). Business events (publications) decide WHAT is
 * notified and to whom (`planNotices`); a channel only delivers, inside the publication's
 * transaction, so a rollback rolls the delivery back too. Batch 3.5 has exactly one channel,
 * `IN_APP` (rows read through `/me/notifications`). A future channel (email, after a provider
 * is approved, B13-7) plugs in here with a transactional outbox, without touching the event
 * generation.
 */
export interface NotificationChannel {
  readonly kind: 'IN_APP';
  /** Delivers the notices of one publication; returns how many were recorded. */
  deliver(tx: Tx, publicationId: string, notices: readonly DeliverableNotice[]): Promise<number>;
}

export interface DeliverableNotice extends PlannedNotice {
  readonly deliverable: boolean;
}

/** The in-app channel: one `notifications` row per notice (S38, R5.2). */
export const IN_APP_CHANNEL: NotificationChannel = {
  kind: 'IN_APP',
  async deliver(tx, publicationId, notices) {
    if (notices.length === 0) return 0;
    // One statement for the whole publication (no N+1). The unique key (publication,
    // recipient, subject) makes a duplicate impossible; the insert guard checks recipient and
    // subject against the publication (direct SQL included).
    return tx.$executeRaw`
      INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type,
        subject_id, occurrence_id, local_date, publication_id)
      SELECT i, r, d::notification_delivery_state, k::notification_kind,
             t::notification_subject_type, s, o, ld, ${publicationId}::uuid
      FROM unnest(${notices.map(() => uuid7())}::uuid[],
                  ${notices.map((n) => n.recipientPersonId)}::uuid[],
                  ${notices.map((n) => (n.deliverable ? 'DELIVERABLE' : 'UNDELIVERABLE_AT_CREATION'))}::text[],
                  ${notices.map((n) => n.kind)}::text[],
                  ${notices.map((n) => n.subjectType)}::text[],
                  ${notices.map((n) => n.subjectId)}::uuid[],
                  ${notices.map((n) => n.occurrenceId)}::uuid[],
                  ${notices.map((n) => n.localDate)}::date[])
        AS x(i, r, d, k, t, s, o, ld)`;
  },
};

/** The channels in use (Batch 3.5: in-app only; no email, SMS, push or worker). */
export const NOTIFICATION_CHANNELS: readonly NotificationChannel[] = [IN_APP_CHANNEL];
