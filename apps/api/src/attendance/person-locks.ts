import type { Prisma } from '../generated/prisma/client.js';
import { AppException } from '../common/errors/app-exception.js';

type Tx = Prisma.TransactionClient;

/** PostgreSQL `lock_not_available` (a `NOWAIT` lock request that could not be granted). */
export function isLockNotAvailable(error: unknown): boolean {
  const code =
    (error as { meta?: { code?: unknown }; code?: unknown }).meta?.code ??
    (error as { code?: unknown }).code;
  return code === '55P03' || String((error as Error)?.message).includes('could not obtain lock');
}

/**
 * Batch 4.5B-1 (OPEN-DECISIONS §0j, Q1/Q2; CONCURRENCY rule R1): the late-Person backstop.
 *
 * A multi-Person writer locks every Person it knows of before any duty, coverage, slot or
 * template row. Single-Person actors (kiosk capture, presence confirmation, the derivation
 * consumer) hold one Person and may then wait for a key-share lock on a duty or coverage row
 * through their foreign keys, so a writer holding such a row must never WAIT for a Person: that
 * closes a cycle. A Person discovered only after the duty locks is therefore taken with
 * `NOWAIT`. If it is held, the whole request is refused with a retryable `409 CONFLICT` and
 * rolls back (no partial publication or recompute request). Persons this transaction already
 * holds are granted immediately (a transaction never conflicts with itself), so in the normal
 * case this is a no-op re-lock.
 */
export async function lockLatePersonsNowait(
  tx: Tx,
  personIds: Iterable<string>,
  detail = 'Attendance was recorded for this schedule while it was being changed. Please try again.',
): Promise<void> {
  const ids = [...new Set(personIds)].sort();
  if (ids.length === 0) return;
  try {
    await tx.$queryRaw`SELECT id FROM persons WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE NOWAIT`;
  } catch (error) {
    if (isLockNotAvailable(error)) throw new AppException('CONFLICT', { detail });
    throw error;
  }
}

/** The Persons of these assignments (an assignment's Person never changes). */
export async function personsOfAssignments(
  tx: Tx,
  assignmentIds: Iterable<string>,
): Promise<string[]> {
  const ids = [...new Set(assignmentIds)];
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<{ person_id: string }[]>`
    SELECT DISTINCT person_id FROM assignments WHERE id = ANY(${ids}::uuid[])`;
  return rows.map((r) => r.person_id);
}
