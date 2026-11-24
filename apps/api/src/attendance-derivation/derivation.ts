import { raiseException } from '../attendance/attendance-exceptions.js';
import { reconcilePresence } from '../attendance-presence/presence-reconciliation.js';
import { recomputePhysicalDay } from '../attendance-jobs/physical-day.js';
import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { DERIVATION_VERSION, type RaisedException, type WindowResult, deriveWindow } from './derive.js';
import { PRESENCE_FINGERPRINT_VERSION } from '../attendance-presence/presence-responsibilities.js';
import { loadWindow } from './derivation-inputs.js';

type Tx = Prisma.TransactionClient;

/** The OPEN exceptions an owner-day derivation owns (and may supersede, Q4). */
const OWNER_TYPES = [
  'UNSCHEDULED_ATTENDANCE',
  'AMBIGUOUS_ALLOCATION',
  'UNAUTHORIZED_OVERLAP',
  'REQUIRED_BREAK_NOT_TAKEN',
  'LOCATION_MISMATCH',
] as const;
/** The OPEN exceptions a segment classification owns. */
const SEGMENT_TYPES = ['LATE_START', 'EARLY_DEPARTURE'] as const;

/** Allow the derivation-only writes (allocation and assignment-day guards, supersession). */
export async function enableDerivationWrites(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT set_config('iok.attendance_derivation', 'on', true)`;
}

async function raiseAll(
  tx: Tx,
  personId: string,
  items: readonly RaisedException[],
  now: Date,
): Promise<void> {
  for (const e of items) {
    await raiseException(tx, {
      personId,
      type: e.type,
      localDate: e.localDate,
      dedupe: e.dedupe,
      details: e.details,
      now,
      sessionId: e.sessionId,
      eventId: e.eventId,
      occurrenceId: e.occurrenceId,
      ownerProgramId: e.ownerProgramId,
      derivationOwnerDate: e.derivationOwnerDate,
    });
  }
}

/**
 * Q4: supersede the OPEN exceptions of `types` that this derivation step owns (same owner date)
 * and no longer derives. The exact causal predicate is the derivation itself: a cause that still
 * exists is raised again under the same dedupe key, so only causes that disappeared are left.
 * The original row, its details and dedupe key are preserved; the reason and the causal
 * derivation hash are recorded. RESOLVED and DISMISSED rows are never touched.
 */
async function supersedeStale(
  tx: Tx,
  personId: string,
  ownerDate: string,
  types: readonly string[],
  keep: readonly string[],
  hash: Buffer | null,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE attendance_exceptions
    SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz,
        superseded_reason = 'CAUSE_NO_LONGER_DERIVED', superseded_derivation_hash = ${hash},
        version = version + 1, updated_at = ${now}::timestamptz
    WHERE person_id = ${personId}::uuid AND derivation_owner_date = ${ownerDate}::date
      AND status = 'OPEN' AND type::text = ANY(${[...types]}::text[])
      AND NOT (dedupe_key = ANY(${[...keep]}::text[]))`;
}

/**
 * Q4: a PRESENCE_NOT_CONFIRMED prompt is superseded only when a published cancellation or
 * release removed the expected responsibility: the occurrence is no longer published live, the
 * holder's whole duty is released by published releases, or the substitute's published coverage
 * is withdrawn. A re-timed, re-confirmed or reassigned responsibility, a policy change or a late
 * (FLAGGED) confirmation never supersedes it.
 */
async function supersedeCancelledPrompts(
  tx: Tx,
  personId: string,
  dates: readonly string[],
  segments: WindowResultSegments,
  hashes: ReadonlyMap<string, Buffer | null>,
  now: Date,
): Promise<void> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      local_date: Date;
      occurrence_id: string;
      live: boolean;
      holder: string;
      had_coverage: boolean;
    }[]
  >`
    SELECT x.id, x.local_date, x.occurrence_id, o.published_live AS live, o.person_id AS holder,
           EXISTS (SELECT 1 FROM coverage_assignments c
                   WHERE c.occurrence_id = x.occurrence_id AND c.substitute_person_id = ${personId}::uuid) AS had_coverage
    FROM attendance_exceptions x JOIN shift_occurrences o ON o.id = x.occurrence_id
    WHERE x.person_id = ${personId}::uuid AND x.type = 'PRESENCE_NOT_CONFIRMED' AND x.status = 'OPEN'
      AND x.local_date = ANY(${[...dates]}::date[])`;
  for (const r of rows) {
    const mine = segments.filter((s) => s.occurrenceId === r.occurrence_id);
    let reason: string | null = null;
    if (!r.live) reason = 'PUBLISHED_CANCELLATION';
    else if (r.holder === personId && !mine.some((s) => s.role === 'ORIGINAL')) {
      reason = 'PUBLISHED_RELEASE';
    } else if (r.holder !== personId && r.had_coverage && !mine.some((s) => s.role === 'COVERAGE')) {
      reason = 'PUBLISHED_COVERAGE_WITHDRAWN';
    }
    if (reason === null) continue;
    const hash = hashes.get(r.local_date.toISOString().slice(0, 10)) ?? null;
    await tx.$executeRaw`
      UPDATE attendance_exceptions
      SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz, superseded_reason = ${reason},
          superseded_derivation_hash = ${hash}, version = version + 1, updated_at = ${now}::timestamptz
      WHERE id = ${r.id}::uuid AND status = 'OPEN'`;
  }
}

type WindowResultSegments = readonly { readonly occurrenceId: string; readonly role: string }[];

export interface StoredWindow {
  readonly result: WindowResult;
  readonly owners: readonly string[];
}

/**
 * Batch 4.5A: derive and store one window of a Person (owners `center − 1 … center + 1`) inside
 * the caller's transaction. The caller holds the Person row lock (the single attendance
 * serialization point) and the window's pending request rows; every projection row written here
 * commits atomically with the caller's acknowledgement.
 */
export async function deriveAndStore(
  tx: Tx,
  personId: string,
  center: string,
  at: Date,
  /** The dates of the Person's pending requests in the window (each gets a day row). */
  pendingDates: readonly string[] = [center],
): Promise<StoredWindow> {
  await enableDerivationWrites(tx);
  const loaded = await loadWindow(tx, personId, center);
  // Only Person-days with evidence, a request or an earlier row get a day row: a neighbouring
  // date with nothing on it is derived (it may own nothing) but not materialized.
  const materialized = loaded.owners.filter(
    (d) =>
      d === center ||
      pendingDates.includes(d) ||
      loaded.storedDayStates.has(d) ||
      loaded.sessions.some((s) => s.ownerDate === d),
  );
  const inputs = { ...loaded, owners: materialized };
  // The physical projection of each owner date (4.3B semantics, unchanged), written first.
  for (const d of inputs.owners) await recomputePhysicalDay(tx, personId, d, at);
  const existing = await tx.$queryRaw<{ local_date: Date; assignment_id: string }[]>`
    SELECT local_date, assignment_id FROM attendance_day_assignments
    WHERE person_id = ${personId}::uuid
      AND local_date BETWEEN ${inputs.aggregateDates[0]!}::date
                         AND ${inputs.aggregateDates[inputs.aggregateDates.length - 1]!}::date`;
  const result = deriveWindow(
    inputs,
    new Set(existing.map((r) => `${r.local_date.toISOString().slice(0, 10)}|${r.assignment_id}`)),
  );

  for (const o of result.owners) {
    await tx.$executeRaw`
      DELETE FROM attendance_allocations WHERE person_id = ${personId}::uuid AND owner_date = ${o.date}::date`;
    if (o.state === 'UNDERIVABLE') {
      await tx.$executeRaw`
        UPDATE attendance_days SET derivation_state = 'UNDERIVABLE', derivation_version = ${DERIVATION_VERSION},
          derivation_hash = NULL, derived_at = ${at}::timestamptz, underivable_code = ${o.underivableCode},
          updated_at = ${at}::timestamptz
        WHERE person_id = ${personId}::uuid AND local_date = ${o.date}::date`;
      continue;
    }
    for (const a of o.allocations) {
      const s = a.segment;
      await tx.$executeRaw`
        INSERT INTO attendance_allocations (id, person_id, owner_date, local_date, session_id, role,
          assignment_id, program_id, occurrence_id, occurrence_revision, coverage_assignment_id,
          coverage_revision, release_requests, segment_start_at, segment_end_at, segment_fingerprint,
          fingerprint_version, policy_revision_id, start_at, end_at, net_ms, paid_break_ms,
          unpaid_break_ms, unclassified_break_ms, overlap_status, overlap_authorization_ids,
          ambiguous, declared_assignment_id, derivation_version, created_at)
        VALUES (${uuid7(at.getTime())}::uuid, ${personId}::uuid, ${o.date}::date, ${a.localDate}::date,
          ${a.sessionId}::uuid, ${a.role}::attendance_allocation_role,
          ${s?.assignmentId ?? null}::uuid, ${s?.programId ?? null}::uuid, ${s?.occurrenceId ?? null}::uuid,
          ${s?.occurrenceRevision ?? null}::int, ${s?.coverageAssignmentId ?? null}::uuid,
          ${s?.coverageRevision ?? null}::int,
          ${JSON.stringify(s ? s.releaseRequests : [])}::jsonb,
          ${s ? new Date(s.start) : null}::timestamptz, ${s ? new Date(s.end) : null}::timestamptz,
          ${s ? s.fingerprint : null}, ${s ? PRESENCE_FINGERPRINT_VERSION : null}::smallint,
          ${s && s.resolution.ok ? s.resolution.revisionId : null}::uuid,
          ${new Date(a.start)}::timestamptz, ${new Date(a.end)}::timestamptz, ${a.netMs}::bigint,
          ${a.paidBreakMs}::bigint, ${a.unpaidBreakMs}::bigint, ${a.unclassifiedBreakMs}::bigint,
          ${a.overlapStatus}::attendance_overlap_status, ${[...a.overlapAuthorizationIds]}::uuid[],
          ${a.ambiguous}, ${a.declaredAssignmentId}::uuid, ${DERIVATION_VERSION}, ${at}::timestamptz)`;
    }
    await tx.$executeRaw`
      UPDATE attendance_days SET derivation_state = ${o.state}::attendance_day_derivation_state,
        derivation_version = ${DERIVATION_VERSION}, derivation_hash = ${o.hash},
        derived_at = ${at}::timestamptz, underivable_code = NULL,
        physical_ms = ${o.physicalMs}::bigint, net_unique_ms = ${o.netUniqueMs}::bigint,
        unique_scheduled_ms = ${o.uniqueScheduledMs}::bigint, unscheduled_ms = ${o.unscheduledMs}::bigint,
        ambiguous_ms = ${o.ambiguousMs}::bigint, break_paid_ms = ${o.breakPaidMs}::bigint,
        break_unpaid_ms = ${o.breakUnpaidMs}::bigint, break_mixed_ms = ${o.breakMixedMs}::bigint,
        break_unclassified_ms = ${o.breakUnclassifiedMs}::bigint,
        presence_expected_count = ${o.presenceExpected}, presence_confirmed_count = ${o.presenceConfirmed},
        presence_flagged_count = ${o.presenceFlagged}, updated_at = ${at}::timestamptz
      WHERE person_id = ${personId}::uuid AND local_date = ${o.date}::date`;
    await raiseAll(tx, personId, o.exceptions, at);
    await supersedeStale(
      tx,
      personId,
      o.date,
      OWNER_TYPES,
      o.exceptions.map((e) => e.dedupe),
      o.hash,
      at,
    );
  }

  const ownerHashes = new Map(result.owners.map((o) => [o.date, o.hash]));
  await raiseAll(tx, personId, result.segmentExceptions, at);
  for (const d of result.segmentExceptionDates) {
    await supersedeStale(
      tx,
      personId,
      d,
      SEGMENT_TYPES,
      result.segmentExceptions.filter((e) => e.derivationOwnerDate === d).map((e) => e.dedupe),
      ownerHashes.get(d) ?? null,
      at,
    );
  }

  for (const r of result.assignmentDays) {
    const underivable = r.state === 'UNDERIVABLE';
    const v = (n: number) => (underivable ? null : n);
    await tx.$executeRaw`
      INSERT INTO attendance_day_assignments (person_id, local_date, assignment_id, derivation_state,
        derivation_version, derivation_hash, underivable_code, attributed_ms, attributed_scheduled_ms,
        paid_break_ms, unpaid_break_ms, presence_expected_count, presence_confirmed_count,
        presence_flagged_count, derived_at, created_at, updated_at)
      VALUES (${personId}::uuid, ${r.date}::date, ${r.assignmentId}::uuid,
        ${r.state}::attendance_day_derivation_state, ${DERIVATION_VERSION}, ${r.hash},
        ${r.underivableCode}, ${v(r.attributedMs)}::bigint, ${v(r.attributedScheduledMs)}::bigint,
        ${v(r.paidBreakMs)}::bigint, ${v(r.unpaidBreakMs)}::bigint, ${v(r.presenceExpected)}::int,
        ${v(r.presenceConfirmed)}::int, ${v(r.presenceFlagged)}::int, ${at}::timestamptz,
        ${at}::timestamptz, ${at}::timestamptz)
      ON CONFLICT (person_id, local_date, assignment_id) DO UPDATE SET
        derivation_state = EXCLUDED.derivation_state, derivation_version = EXCLUDED.derivation_version,
        derivation_hash = EXCLUDED.derivation_hash, underivable_code = EXCLUDED.underivable_code,
        attributed_ms = EXCLUDED.attributed_ms, attributed_scheduled_ms = EXCLUDED.attributed_scheduled_ms,
        paid_break_ms = EXCLUDED.paid_break_ms, unpaid_break_ms = EXCLUDED.unpaid_break_ms,
        presence_expected_count = EXCLUDED.presence_expected_count,
        presence_confirmed_count = EXCLUDED.presence_confirmed_count,
        presence_flagged_count = EXCLUDED.presence_flagged_count, derived_at = EXCLUDED.derived_at,
        updated_at = EXCLUDED.updated_at`;
  }

  await supersedeCancelledPrompts(tx, personId, inputs.owners, inputs.segments, ownerHashes, at);
  // Batch 4.4 (4.4-Q1): live presence confirmations are compared with the current published
  // state in the same transaction as the acknowledgement.
  for (const d of inputs.owners) await reconcilePresence(tx, personId, d, at);
  return { result, owners: inputs.owners };
}

/**
 * The physical-only fallback (Owner safeguard §5): after a transient full-derivation failure,
 * the request's own date gets its 4.3B physical projection and nothing else. Any earlier full
 * values and allocations of that date are removed, so no stale FULL result outlives the newer
 * evidence; the request stays pending for the full derivation.
 */
export async function storePhysicalOnly(
  tx: Tx,
  personId: string,
  date: string,
  at: Date,
): Promise<void> {
  await enableDerivationWrites(tx);
  await tx.$executeRaw`
    DELETE FROM attendance_allocations WHERE person_id = ${personId}::uuid AND owner_date = ${date}::date`;
  await recomputePhysicalDay(tx, personId, date, at);
  // The assignment-days this date's sessions can reach no longer have a valid full derivation.
  await tx.$executeRaw`
    UPDATE attendance_day_assignments SET derivation_state = 'PHYSICAL_ONLY', derivation_hash = NULL,
      underivable_code = NULL, attributed_ms = NULL, attributed_scheduled_ms = NULL,
      paid_break_ms = NULL, unpaid_break_ms = NULL, presence_expected_count = NULL,
      presence_confirmed_count = NULL, presence_flagged_count = NULL, derived_at = ${at}::timestamptz,
      updated_at = ${at}::timestamptz
    WHERE person_id = ${personId}::uuid
      AND local_date BETWEEN ${date}::date - 1 AND ${date}::date + 1`;
  await reconcilePresence(tx, personId, date, at);
}
