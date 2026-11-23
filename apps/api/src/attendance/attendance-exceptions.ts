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

/** P4-D16 severities (event-specific exceptions only). */
export const EXCEPTION_SEVERITY: Record<PhysicalExceptionType, 'REVIEW' | 'BLOCKS_APPROVAL'> = {
  MISSING_CLOCK_IN: 'REVIEW',
  MISSING_CLOCK_OUT: 'BLOCKS_APPROVAL',
  BREAK_END_MISSING: 'REVIEW',
  LONG_SESSION: 'REVIEW',
  NETWORK_UNEXPECTED: 'BLOCKS_APPROVAL',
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
    readonly type: PhysicalExceptionType;
    readonly localDate: string;
    readonly dedupe: string;
    readonly details: Record<string, number | string | boolean>;
    readonly now: Date;
    readonly eventId?: string;
    readonly sessionId?: string;
    readonly breakId?: string;
  },
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id,
      session_id, break_id, dedupe_key, details, created_at, updated_at)
    VALUES (${uuid7(input.now.getTime())}::uuid, ${input.personId}::uuid, ${input.localDate}::date,
            ${input.type}::attendance_exception_type,
            ${EXCEPTION_SEVERITY[input.type]}::attendance_exception_severity,
            ${input.eventId ?? null}::uuid, ${input.sessionId ?? null}::uuid,
            ${input.breakId ?? null}::uuid, ${input.dedupe}, ${JSON.stringify(input.details)}::jsonb,
            ${input.now}::timestamptz, ${input.now}::timestamptz)
    ON CONFLICT (dedupe_key) WHERE status IN ('OPEN', 'RESOLVED', 'DISMISSED') DO NOTHING`;
}
