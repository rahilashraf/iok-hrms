import { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';

type Tx = Prisma.TransactionClient;

export type KioskSecurityEventType =
  | 'ENROLLMENT_IP_LIMIT'
  | 'ENROLLMENT_GLOBAL_LIMIT'
  | 'DEVICE_THROTTLED'
  | 'DEVICE_REFUSAL_SPIKE'
  | 'PERSON_DEVICE_LOCKED'
  | 'PERSON_REPEATED_DEVICE_LOCKS'
  | 'PERSON_LOCKED'
  | 'ORGANIZATION_FAILURE_THRESHOLD'
  | 'NETWORK_UNEXPECTED';

const PERSON_EVENTS = new Set<KioskSecurityEventType>([
  'PERSON_DEVICE_LOCKED',
  'PERSON_REPEATED_DEVICE_LOCKS',
  'PERSON_LOCKED',
]);

/** Events that notify administrators (a first device lock of a Person is recorded only). */
const NOTIFYING = new Set<KioskSecurityEventType>([
  'ENROLLMENT_IP_LIMIT',
  'ENROLLMENT_GLOBAL_LIMIT',
  'DEVICE_THROTTLED',
  'DEVICE_REFUSAL_SPIKE',
  'PERSON_REPEATED_DEVICE_LOCKS',
  'PERSON_LOCKED',
  'ORGANIZATION_FAILURE_THRESHOLD',
  'NETWORK_UNEXPECTED',
]);

/** At most one notice per type and subject in this window (4.2-Q2: no flooding). */
const NOTICE_WINDOW_MS: Record<KioskSecurityEventType, number> = {
  ENROLLMENT_IP_LIMIT: 3_600_000,
  ENROLLMENT_GLOBAL_LIMIT: 3_600_000,
  DEVICE_THROTTLED: 3_600_000,
  DEVICE_REFUSAL_SPIKE: 3_600_000,
  PERSON_DEVICE_LOCKED: 86_400_000,
  PERSON_REPEATED_DEVICE_LOCKS: 86_400_000,
  // Every Person-wide lock notifies (KIOSK-SECURITY §4.4), but never twice within a minute.
  PERSON_LOCKED: 60_000,
  ORGANIZATION_FAILURE_THRESHOLD: 3_600_000,
  NETWORK_UNEXPECTED: 3_600_000,
};

/** Event rows for the same subject are also bounded (a repeated condition is one row per window). */
const RECORD_WINDOW_MS: Partial<Record<KioskSecurityEventType, number>> = {
  NETWORK_UNEXPECTED: 3_600_000,
  ORGANIZATION_FAILURE_THRESHOLD: 3_600_000,
  ENROLLMENT_GLOBAL_LIMIT: 3_600_000,
  ENROLLMENT_IP_LIMIT: 900_000,
  DEVICE_THROTTLED: 600_000,
  DEVICE_REFUSAL_SPIKE: 600_000,
};

const EVENT_LOCK_CLASS = 7_403;

export interface SecurityEventInput {
  readonly type: KioskSecurityEventType;
  readonly at: Date;
  readonly deviceId?: string | null;
  readonly personId?: string | null;
  readonly sourceIp?: string | null;
  /** Small, non-secret facts only (counts, thresholds). Never a PIN, code, token or number. */
  readonly details?: Record<string, number | string | boolean>;
}

export interface RecordedSecurityEvent {
  readonly id: string | null;
  readonly notified: boolean;
  readonly recipients: number;
}

/**
 * Kiosk security events (Owner decision 4.2-Q2). The append-only `kiosk_security_events` row is
 * the evidence and does not depend on notification delivery. Notices go only through the existing
 * Phase 3.5 in-app notification centre (no other channel):
 * - device, network, enrollment and organization events: users holding `kiosks.manage`
 *   organization-wide;
 * - Person-related lockouts: users holding `attendance.manage_pins` organization-wide.
 * Recipients are the accounts' linked ACTIVE Persons (notifications are addressed to Persons);
 * an account without a link receives nothing, and the count is kept in the event's details.
 * The notice content is built at read time with the reader's CURRENT authority and age
 * protection; the row stores ids only.
 *
 * Runs inside the caller's transaction. A per-(type, subject) advisory lock makes the
 * deduplication exact under concurrency.
 */
export async function recordSecurityEvent(
  tx: Tx,
  input: SecurityEventInput,
): Promise<RecordedSecurityEvent> {
  const subject = input.personId ?? input.deviceId ?? input.sourceIp ?? 'organization';
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EVENT_LOCK_CLASS}::int,
                                                   hashtext(${`${input.type}:${subject}`}))`;
  const recordWindow = RECORD_WINDOW_MS[input.type];
  if (recordWindow !== undefined) {
    const recent = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM kiosk_security_events
      WHERE type = ${input.type}::kiosk_security_event_type
        AND ${subjectSql(input)}
        AND occurred_at > ${new Date(input.at.getTime() - recordWindow)}::timestamptz`;
    if (Number(recent[0]?.n ?? 0) > 0) return { id: null, notified: false, recipients: 0 };
  }
  let notify = NOTIFYING.has(input.type);
  if (notify) {
    const prior = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM kiosk_security_events
      WHERE type = ${input.type}::kiosk_security_event_type AND notified
        AND ${subjectSql(input)}
        AND occurred_at > ${new Date(input.at.getTime() - NOTICE_WINDOW_MS[input.type])}::timestamptz`;
    notify = Number(prior[0]?.n ?? 0) === 0;
  }
  const personEvent = PERSON_EVENTS.has(input.type);
  const recipients = notify
    ? await recipientsFor(tx, personEvent ? 'attendance.manage_pins' : 'kiosks.manage')
    : { persons: [] as string[], unlinked: 0 };
  const id = uuid7(input.at.getTime());
  const details = {
    ...(input.details ?? {}),
    ...(notify ? { undeliverableAccounts: recipients.unlinked } : {}),
  };
  await tx.$executeRaw`
    INSERT INTO kiosk_security_events (id, occurred_at, type, device_id, person_id, source_ip,
                                       details, notified)
    VALUES (${id}::uuid, ${input.at}::timestamptz, ${input.type}::kiosk_security_event_type,
            ${input.deviceId ?? null}::uuid, ${input.personId ?? null}::uuid,
            ${input.sourceIp ?? null}::inet, ${JSON.stringify(details)}::jsonb,
            ${notify && recipients.persons.length > 0})`;
  if (notify && recipients.persons.length > 0) {
    const kind = personEvent ? 'KIOSK_PIN_LOCKOUT_NOTICE' : 'KIOSK_SECURITY_NOTICE';
    await tx.$executeRaw`
      INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type,
                                 subject_id)
      SELECT i, r, 'DELIVERABLE'::notification_delivery_state, ${kind}::notification_kind,
             'KIOSK_SECURITY_EVENT'::notification_subject_type, ${id}::uuid
      FROM unnest(${recipients.persons.map(() => uuid7())}::uuid[],
                  ${recipients.persons}::uuid[]) AS x(i, r)
      ON CONFLICT DO NOTHING`;
  }
  return {
    id,
    notified: notify && recipients.persons.length > 0,
    recipients: recipients.persons.length,
  };
}

/** The event's subject: its Person, else its device, else its source address, else none. */
function subjectSql(input: SecurityEventInput): Prisma.Sql {
  if (input.personId) return Prisma.sql`person_id = ${input.personId}::uuid`;
  if (input.deviceId) return Prisma.sql`device_id = ${input.deviceId}::uuid`;
  if (input.sourceIp) return Prisma.sql`source_ip = ${input.sourceIp}::inet`;
  return Prisma.sql`TRUE`;
}

/** Linked ACTIVE Persons of ACTIVE accounts holding `permission` through an ORGANIZATION grant. */
async function recipientsFor(
  tx: Tx,
  permission: 'kiosks.manage' | 'attendance.manage_pins',
): Promise<{ persons: string[]; unlinked: number }> {
  const rows = await tx.$queryRaw<{ person_id: string | null }[]>`
    SELECT DISTINCT CASE WHEN p.status = 'ACTIVE' THEN u.person_id END AS person_id, u.id
    FROM user_role_grants g
    JOIN roles r ON r.id = g.role_id AND r.is_active AND g.scope_type = ANY (r.grantable_scopes)
    JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_key = ${permission}
    JOIN permissions pm ON pm.key = rp.permission_key AND pm.status = 'ACTIVE'
      AND 'ORGANIZATION' = ANY (pm.allowed_scopes)
    JOIN users u ON u.id = g.user_id AND u.status = 'ACTIVE'
    LEFT JOIN persons p ON p.id = u.person_id
    WHERE g.scope_type = 'ORGANIZATION' AND g.revoked_at IS NULL
      AND g.valid_from <= now() AND (g.valid_until IS NULL OR g.valid_until > now())`;
  const persons = [...new Set(rows.map((r) => r.person_id).filter((x): x is string => x !== null))];
  return { persons, unlinked: rows.filter((r) => r.person_id === null).length };
}
