import type { Prisma } from '../generated/prisma/client.js';
import { raiseException } from '../attendance/attendance-exceptions.js';
import {
  type PresenceResponsibility,
  presenceResponsibilities,
} from './presence-responsibilities.js';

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

/*
 * Batch 4.4's presence-only publication hook (`requestPresenceReconciliation`) was consolidated
 * in Batch 4.5B-1 into the generalized hook `requestPublicationRederivation`
 * (attendance/schedule-evidence.ts): one statement, one pending request per Person-day, the same
 * presence semantics (4.4-Q1) and the same NOWAIT safety net.
 */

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
 *
 * Batch 4.5P (C1): the derivation passes the date's responsibilities it already computed in the
 * same transaction (`WindowInputs.presence`, from the window's published segments and policy
 * facts, filtered to the date), so reconciliation uses exactly the state the derivation used. The
 * schedule and policy writers that reach this Person wait for the Person lock (or the
 * policy-change fence) that the consumer holds, and the derivation's two input-watermark reads
 * verified the inputs; a change landing later advances or opens a pending request, so the next
 * window reconciles it (nothing is lost). Equal to a fresh `[date, date]` read, except that the
 * window's wider context history can resolve a segment that starts after midnight of the date,
 * which a fresh single-date read would leave unresolved (the window's result is the complete one).
 * Omitted (the physical-only fallback): read here, as before.
 */
export async function reconcilePresence(
  tx: Tx,
  personId: string,
  date: string,
  now: Date,
  responsibilities?: readonly PresenceResponsibility[],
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
    (responsibilities ?? (await presenceResponsibilities(tx, personId, date, date))).map((r) => [
      r.occurrenceId,
      r,
    ]),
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
