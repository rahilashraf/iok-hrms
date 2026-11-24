import type { Prisma } from '../generated/prisma/client.js';
import { raiseException } from '../attendance/attendance-exceptions.js';
import { AppException } from '../common/errors/app-exception.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { presenceResponsibilities } from './presence-responsibilities.js';

type Tx = Prisma.TransactionClient;

/**
 * Batch 4.4 (review F1): the Persons with a live scheduled confirmation of any of these
 * occurrences (directly, or through these release requests or coverage), locked ascending
 * `FOR UPDATE`. Every `writePublication` caller calls this BEFORE it locks slot, duty, request or
 * coverage rows, so the publication hook below never takes a Person lock after a duty lock
 * (capture, detection and the consumer hold a Person and then take `FOR KEY SHARE` on the duty
 * through their foreign keys; a late Person lock would close a cycle). Returns the locked ids.
 */
export async function lockPresencePersons(
  tx: Tx,
  input: {
    readonly occurrenceIds: readonly string[];
    readonly requirementIds?: readonly string[];
    readonly coverageIds?: readonly string[];
    /**
     * Batch 4.5B-1 (Q1, Q2): further Persons the caller will touch (successor holders, coverage
     * targets, substitutes), locked in the same ascending statement, so the caller never waits
     * for a Person after its duty and coverage locks.
     */
    readonly personIds?: readonly string[];
  },
): Promise<string[]> {
  const occ = [...input.occurrenceIds];
  const req = [...(input.requirementIds ?? [])];
  const cov = [...(input.coverageIds ?? [])];
  const extra = [...new Set(input.personIds ?? [])];
  if (occ.length === 0 && req.length === 0 && cov.length === 0 && extra.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM persons WHERE id = ANY(${extra}::uuid[]) OR id IN (
      SELECT p.person_id FROM presence_confirmations p
      WHERE p.status IN ('CONFIRMED', 'FLAGGED') AND p.occurrence_id IN (
        SELECT unnest(${occ}::uuid[])
        UNION SELECT occurrence_id FROM coverage_requirements WHERE id = ANY(${req}::uuid[])
        UNION SELECT occurrence_id FROM coverage_assignments WHERE id = ANY(${cov}::uuid[])))
    ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}

/**
 * Batch 4.4, Owner decision 4.4-Q1 (option A, narrowly scoped): the minimum Phase 3 publication
 * integration for live presence confirmations.
 *
 * Called by `writePublication` — the single writer of published duty, release-request and
 * coverage state, used by every publication and workforce-impact entry point — inside the
 * publication transaction, after the published state was written. For every Person-day with a
 * live (CONFIRMED or FLAGGED) scheduled confirmation of an occurrence the publication touched
 * (the duty itself, or a release request or coverage of it), it inserts or advances the durable
 * recompute request (reason PUBLICATION). The confirmation itself is never changed.
 *
 * Lock order (review F1): every caller has already locked these Persons with
 * {@link lockPresencePersons} before its slot and duty locks; they are locked again here only as
 * a no-op safety net, so a request row is never written without its Person lock (the 4.3B
 * producer order).
 *
 * Nothing else of Batch 4.5 is done here: no timed or allocation recomputation, no preview
 * warning, no approval invalidation. Returns the number of Person-days requested.
 */
export async function requestPresenceReconciliation(
  tx: Tx,
  input: {
    readonly occurrenceIds: readonly string[];
    readonly requirementIds: readonly string[];
    readonly coverageIds: readonly string[];
    readonly publicationId: string;
    readonly at: Date;
  },
): Promise<number> {
  if (
    input.occurrenceIds.length === 0 &&
    input.requirementIds.length === 0 &&
    input.coverageIds.length === 0
  ) {
    return 0;
  }
  const rows = await tx.$queryRaw<{ person_id: string; local_date: Date }[]>`
    SELECT DISTINCT p.person_id, p.occurrence_local_date AS local_date
    FROM presence_confirmations p
    WHERE p.status IN ('CONFIRMED', 'FLAGGED') AND p.occurrence_id IN (
      SELECT unnest(${[...input.occurrenceIds]}::uuid[])
      UNION SELECT occurrence_id FROM coverage_requirements WHERE id = ANY(${[...input.requirementIds]}::uuid[])
      UNION SELECT occurrence_id FROM coverage_assignments WHERE id = ANY(${[...input.coverageIds]}::uuid[]))
    ORDER BY p.person_id, local_date`;
  if (rows.length === 0) return 0;
  const persons = [...new Set(rows.map((r) => r.person_id))].sort();
  // Re-review R2: the callers locked these Persons before their duty locks. A Person whose
  // confirmation appeared after that (a capture that committed in between) is locked here only if
  // no other transaction holds it (NOWAIT): this transaction never waits for a Person while it
  // holds duty rows, so no lock cycle can form; the publication is refused for a retry instead.
  try {
    await tx.$queryRaw`SELECT id FROM persons WHERE id = ANY(${persons}::uuid[]) ORDER BY id FOR UPDATE NOWAIT`;
  } catch (error) {
    const code =
      (error as { meta?: { code?: unknown }; code?: unknown }).meta?.code ??
      (error as { code?: unknown }).code;
    if (code === '55P03' || String((error as Error).message).includes('could not obtain lock')) {
      throw new AppException('CONFLICT', {
        detail:
          'Attendance was recorded for this schedule while it was being published. Please publish again.',
      });
    }
    throw error;
  }
  // One statement for every Person-day (review F5); each row is distinct, so each pending
  // request's generation advances exactly once.
  await tx.$executeRaw`
    INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref, created_at)
    SELECT x.id, x.person_id, x.local_date, 'PUBLICATION', ${input.publicationId}::uuid, ${input.at}::timestamptz
    FROM unnest(${rows.map(() => uuid7(input.at.getTime()))}::uuid[],
                ${rows.map((r) => r.person_id)}::uuid[],
                ${rows.map((r) => r.local_date.toISOString().slice(0, 10))}::date[])
      AS x(id, person_id, local_date)
    ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE
      SET physical_generation = attendance_recompute_requests.physical_generation + 1,
          physical_next_attempt_at = NULL`;
  return rows.length;
}

/**
 * Batch 4.4 (4.4-Q1, Q2): reconcile a Person-day's live scheduled confirmations with the current
 * PUBLISHED state, run by the recompute consumer under the Person lock in the same transaction
 * that acknowledges the request (idempotent and restart-safe: a crash rolls both back).
 *
 * The expectation each confirmation recorded (fingerprint version 1: occurrence revision, role,
 * assignment, every segment interval, coverage assignment and revision, published release
 * requests) is re-derived; when it no longer matches — the duty was cancelled or re-timed,
 * released, covered, re-covered or no longer the Person's — a `SCHEDULE_CHANGED_AFTER_CAPTURE`
 * exception is raised once per (confirmation, new expectation) (AI9 dedupe). The confirmation
 * and its event are preserved unchanged. Returns the number of exceptions raised.
 */
export async function reconcilePresence(
  tx: Tx,
  personId: string,
  date: string,
  now: Date,
): Promise<number> {
  const confirmations = await tx.$queryRaw<
    {
      id: string;
      event_id: string;
      occurrence_id: string;
      segment_fingerprint: Uint8Array;
      owner_program_id: string | null;
    }[]
  >`
    SELECT id, event_id, occurrence_id, segment_fingerprint, owner_program_id
    FROM presence_confirmations
    WHERE person_id = ${personId}::uuid AND occurrence_local_date = ${date}::date
      AND occurrence_id IS NOT NULL AND status IN ('CONFIRMED', 'FLAGGED')
    ORDER BY id`;
  if (confirmations.length === 0) return 0;
  const current = new Map(
    (await presenceResponsibilities(tx, personId, date, date)).map((r) => [r.occurrenceId, r]),
  );
  let raised = 0;
  for (const c of confirmations) {
    const now_ = current.get(c.occurrence_id);
    const recorded = Buffer.from(c.segment_fingerprint);
    if (now_ && now_.fingerprint.equals(recorded)) continue;
    const inserted = await raiseException(tx, {
      personId,
      type: 'SCHEDULE_CHANGED_AFTER_CAPTURE',
      localDate: date,
      eventId: c.event_id,
      confirmationId: c.id,
      occurrenceId: c.occurrence_id,
      ownerProgramId: c.owner_program_id,
      dedupe: `SCHEDULE_CHANGED_AFTER_CAPTURE:${c.id}:${now_ ? now_.fingerprint.toString('hex') : 'NONE'}`,
      details: { change: now_ ? 'EXPECTATION_CHANGED' : 'NO_LONGER_EXPECTED' },
      now,
    });
    if (inserted) raised++;
  }
  return raised;
}
