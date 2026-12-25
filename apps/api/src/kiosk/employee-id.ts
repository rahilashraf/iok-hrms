import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/**
 * The permanent employee ID (Owner decisions ID-1 to ID-5, 2026-12-25; docs/phase-4/EMPLOYEE-ID.md).
 *
 * The attendance number of 4.2-Q4 IS the employee ID: one identifier, stored in
 * `attendance_number_reservations` (every ID ever given, permanent) and `attendance_identities`
 * (the Person's current ID and kiosk PIN state). The database enforces every rule that matters
 * under concurrency, so these helpers never check-then-insert:
 * - 5-10 digits, kept as entered (CHECK constraints on both tables);
 * - never reassigned, to anyone (primary key; reservations cannot be deleted or un-retired);
 * - no two IDs that differ only by leading zeros, live or retired (`..._zero_key` unique index);
 * - one current ID per Person (partial unique index; identity → live reservation trigger).
 *
 * Reserving an ID or creating an identity never makes anyone kiosk-eligible: an identity has no
 * PIN until one is issued or set, and eligibility is derived at the kiosk from assignments and
 * policies (`kiosk-eligibility.ts`), never from the identity.
 */
export const EMPLOYEE_ID_UNAVAILABLE =
  'That employee ID is in use, was used before, or differs from such an ID only by leading zeros. Employee IDs are never reused; choose another.';

/**
 * Reserve `employeeId` for the Person, or refuse with `409 ATTENDANCE_NUMBER_UNAVAILABLE`.
 * `ON CONFLICT DO NOTHING` covers every unique constraint (the ID itself and its zero-stripped
 * value): a concurrent reservation of the same or a zero-equivalent ID waits for the other
 * transaction and then admits exactly one, without aborting this transaction.
 */
export async function reserveEmployeeId(
  tx: Tx,
  personId: string,
  employeeId: string,
  now: Date,
): Promise<void> {
  const rows = await tx.$queryRaw<{ n: string }[]>`
    INSERT INTO attendance_number_reservations (attendance_number, person_id, reserved_at)
    VALUES (${employeeId}, ${personId}::uuid, ${now}::timestamptz)
    ON CONFLICT DO NOTHING RETURNING attendance_number AS n`;
  if (rows.length !== 1) {
    throw new AppException('ATTENDANCE_NUMBER_UNAVAILABLE', { detail: EMPLOYEE_ID_UNAVAILABLE });
  }
}

/**
 * A new Person's employee ID (ID-3, ID-5): the reservation and an identity WITHOUT a PIN, in the
 * caller's transaction (atomic with the profile).
 */
export async function createEmployeeIdentity(
  tx: Tx,
  personId: string,
  employeeId: string,
  now: Date,
): Promise<void> {
  await reserveEmployeeId(tx, personId, employeeId, now);
  await tx.$executeRaw`
    INSERT INTO attendance_identities (person_id, attendance_number, failure_epoch_at, created_at,
                                       updated_at)
    VALUES (${personId}::uuid, ${employeeId}, ${now}::timestamptz, ${now}::timestamptz,
            ${now}::timestamptz)`;
}

/**
 * ID-2 correction (Owner only; the caller authorizes): retire the current ID permanently, reserve
 * the new one, point the identity at it. The PIN, its version, suspension and lockouts are kept
 * (keyed by Person); open kiosk interactions end. Attendance history is keyed by Person, never by
 * the ID, so it stays attributed. The caller holds the identity row lock.
 */
export async function correctEmployeeId(
  tx: Tx,
  personId: string,
  current: string,
  next: string,
  now: Date,
): Promise<void> {
  // Retire first (one live ID per Person); a refused reservation rolls this back.
  await tx.$executeRaw`
    UPDATE attendance_number_reservations SET retired_at = ${now}::timestamptz
    WHERE attendance_number = ${current} AND person_id = ${personId}::uuid AND retired_at IS NULL`;
  await reserveEmployeeId(tx, personId, next, now);
  await tx.$executeRaw`
    UPDATE attendance_identities SET attendance_number = ${next},
      updated_at = ${now}::timestamptz, version = version + 1
    WHERE person_id = ${personId}::uuid`;
  await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE person_id = ${personId}::uuid`;
}
