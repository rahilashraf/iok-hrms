import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';

type Tx = Prisma.TransactionClient;

/** The exception types raised from physical evidence (4.3A capture, 4.3B detection and manual entry). */
export type PhysicalExceptionType =
  | 'MISSING_CLOCK_IN'
  | 'MISSING_CLOCK_OUT'
  | 'BREAK_END_MISSING'
  | 'LONG_SESSION'
  | 'NETWORK_UNEXPECTED';

/** Batch 4.4: the responsibility check-in exceptions (ARCHITECTURE §6, §8). */
export type PresenceExceptionType =
  | 'PRESENCE_OUTSIDE_WINDOW'
  | 'UNSCHEDULED_PRESENCE'
  | 'PRESENCE_NOT_CONFIRMED'
  | 'SCHEDULE_CHANGED_AFTER_CAPTURE';

export type RaisedExceptionType = PhysicalExceptionType | PresenceExceptionType;

/**
 * P4-D16 default severities (ARCHITECTURE §8; event-specific exceptions only). Review prompts,
 * never misconduct. SCHEDULE_CHANGED_AFTER_CAPTURE is REVIEW: approval invalidation (when it
 * becomes BLOCKS) is Batch 4.5/4.6.
 */
export const EXCEPTION_SEVERITY: Record<RaisedExceptionType, 'REVIEW' | 'BLOCKS_APPROVAL'> = {
  MISSING_CLOCK_IN: 'REVIEW',
  MISSING_CLOCK_OUT: 'BLOCKS_APPROVAL',
  BREAK_END_MISSING: 'REVIEW',
  LONG_SESSION: 'REVIEW',
  NETWORK_UNEXPECTED: 'BLOCKS_APPROVAL',
  PRESENCE_OUTSIDE_WINDOW: 'BLOCKS_APPROVAL',
  UNSCHEDULED_PRESENCE: 'BLOCKS_APPROVAL',
  PRESENCE_NOT_CONFIRMED: 'REVIEW',
  SCHEDULE_CHANGED_AFTER_CAPTURE: 'REVIEW',
};

/**
 * Raise (or keep) a deduplicated exception (AI9; review F10): the dedupe key is the cause plus a
 * fingerprint of its inputs, unique across OPEN, RESOLVED and DISMISSED, so the same cause is
 * never raised twice and a dismissed one is never re-raised. Inside the evidence transaction.
 */
export async function raiseException(
  tx: Tx,
  input: {
    readonly personId: string;
    readonly type: RaisedExceptionType;
    readonly localDate: string;
    readonly dedupe: string;
    readonly details: Record<string, number | string | boolean>;
    readonly now: Date;
    readonly eventId?: string;
    readonly sessionId?: string;
    readonly breakId?: string;
    /** Batch 4.4 subjects and owner. */
    readonly occurrenceId?: string;
    readonly confirmationId?: string;
    readonly ownerProgramId?: string | null;
  },
): Promise<boolean> {
  const inserted = await tx.$executeRaw`
    INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id,
      session_id, break_id, occurrence_id, confirmation_id, owner_program_id, dedupe_key, details,
      created_at, updated_at)
    VALUES (${uuid7(input.now.getTime())}::uuid, ${input.personId}::uuid, ${input.localDate}::date,
            ${input.type}::attendance_exception_type,
            ${EXCEPTION_SEVERITY[input.type]}::attendance_exception_severity,
            ${input.eventId ?? null}::uuid, ${input.sessionId ?? null}::uuid,
            ${input.breakId ?? null}::uuid, ${input.occurrenceId ?? null}::uuid,
            ${input.confirmationId ?? null}::uuid, ${input.ownerProgramId ?? null}::uuid,
            ${input.dedupe}, ${JSON.stringify(input.details)}::jsonb,
            ${input.now}::timestamptz, ${input.now}::timestamptz)
    ON CONFLICT (dedupe_key) WHERE status IN ('OPEN', 'RESOLVED', 'DISMISSED') DO NOTHING`;
  return inserted > 0;
}
