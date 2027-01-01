import { raiseException } from '../attendance/attendance-exceptions.js';
import { reevaluatePresencePrompts } from '../attendance-presence/presence-prompts.js';
import { reconcilePresence } from '../attendance-presence/presence-reconciliation.js';
import { PHYSICAL_VERSION, recomputePhysicalDay } from '../attendance-jobs/physical-day.js';
import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import {
  type AllocationRow,
  type AssignmentDayResult,
  DERIVATION_VERSION,
  type RaisedException,
  type WindowResult,
  deriveWindow,
} from './derive.js';
import { PRESENCE_FINGERPRINT_VERSION } from '../attendance-presence/presence-responsibilities.js';
import { type SessionFact, inputWatermark, loadWindow } from './derivation-inputs.js';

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
                   WHERE c.occurrence_id = x.occurrence_id AND c.substitute_person_id = ${personId}::uuid
                     AND c.published_revision IS NOT NULL) AS had_coverage
    FROM attendance_exceptions x JOIN shift_occurrences o ON o.id = x.occurrence_id
    WHERE x.person_id = ${personId}::uuid AND x.type = 'PRESENCE_NOT_CONFIRMED' AND x.status = 'OPEN'
      AND x.local_date = ANY(${[...dates]}::date[])`;
  for (const r of rows) {
    const mine = segments.filter((s) => s.occurrenceId === r.occurrence_id);
    let reason: string | null = null;
    if (!r.live) reason = 'PUBLISHED_CANCELLATION';
    else if (r.holder === personId && !mine.some((s) => s.role === 'ORIGINAL')) {
      reason = 'PUBLISHED_RELEASE';
    } else if (
      r.holder !== personId &&
      r.had_coverage &&
      !mine.some((s) => s.role === 'COVERAGE')
    ) {
      reason = 'PUBLISHED_COVERAGE_WITHDRAWN';
    }
    // The causal derivation is recorded (Q4): no superseding without it.
    const hash = hashes.get(r.local_date.toISOString().slice(0, 10)) ?? null;
    if (reason === null || hash === null) continue;
    await tx.$executeRaw`
      UPDATE attendance_exceptions
      SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz, superseded_reason = ${reason},
          superseded_derivation_hash = ${hash}, version = version + 1, updated_at = ${now}::timestamptz
      WHERE id = ${r.id}::uuid AND status = 'OPEN'`;
  }
}

/** One statement for every allocation of an owner day (replaced as a set). */
async function insertAllocations(
  tx: Tx,
  personId: string,
  ownerDate: string,
  rows: readonly AllocationRow[],
  at: Date,
): Promise<void> {
  if (rows.length === 0) return;
  const col = <T>(f: (a: AllocationRow) => T) => rows.map(f);
  await tx.$executeRaw`
    INSERT INTO attendance_allocations (id, person_id, owner_date, local_date, session_id, role,
      assignment_id, program_id, occurrence_id, occurrence_revision, coverage_assignment_id,
      coverage_revision, release_requests, segment_start_at, segment_end_at, segment_fingerprint,
      fingerprint_version, policy_revision_id, start_at, end_at, net_ms, paid_break_ms,
      unpaid_break_ms, unclassified_break_ms, overlap_status, overlap_authorization_ids,
      ambiguous, declared_assignment_id, derivation_version, created_at, allocation_decision_id)
    SELECT x.id, ${personId}::uuid, ${ownerDate}::date, x.local_date, x.session_id,
      x.role::attendance_allocation_role, x.assignment_id, x.program_id, x.occurrence_id,
      x.occurrence_revision, x.coverage_assignment_id, x.coverage_revision, x.release_requests::jsonb,
      x.segment_start_at, x.segment_end_at, decode(x.fingerprint, 'hex'),
      CASE WHEN x.fingerprint IS NULL THEN NULL ELSE ${PRESENCE_FINGERPRINT_VERSION}::smallint END,
      x.policy_revision_id, x.start_at, x.end_at, x.net_ms, x.paid_break_ms, x.unpaid_break_ms,
      x.unclassified_break_ms, x.overlap_status::attendance_overlap_status,
      CASE WHEN x.auth_ids = '' THEN ARRAY[]::uuid[] ELSE string_to_array(x.auth_ids, ',')::uuid[] END,
      x.ambiguous, x.declared_assignment_id, ${DERIVATION_VERSION}::smallint, ${at}::timestamptz,
      x.allocation_decision_id
    FROM unnest(
      ${col(() => uuid7(at.getTime()))}::uuid[],
      ${col((a) => a.localDate)}::date[],
      ${col((a) => a.sessionId)}::uuid[],
      ${col((a) => a.role)}::text[],
      ${col((a) => a.segment?.assignmentId ?? a.decision?.assignmentId ?? null)}::uuid[],
      ${col((a) => a.segment?.programId ?? a.decision?.programId ?? null)}::uuid[],
      ${col((a) => a.segment?.occurrenceId ?? null)}::uuid[],
      ${col((a) => a.segment?.occurrenceRevision ?? null)}::int[],
      ${col((a) => a.segment?.coverageAssignmentId ?? null)}::uuid[],
      ${col((a) => a.segment?.coverageRevision ?? null)}::int[],
      ${col((a) => JSON.stringify(a.segment ? a.segment.releaseRequests : []))}::text[],
      ${col((a) => (a.segment ? new Date(a.segment.start) : null))}::timestamptz[],
      ${col((a) => (a.segment ? new Date(a.segment.end) : null))}::timestamptz[],
      ${col((a) => a.segment?.fingerprint.toString('hex') ?? null)}::text[],
      ${col((a) => (a.segment && a.segment.resolution.ok ? a.segment.resolution.revisionId : (a.decision?.policyRevisionId ?? null)))}::uuid[],
      ${col((a) => new Date(a.start))}::timestamptz[],
      ${col((a) => new Date(a.end))}::timestamptz[],
      ${col((a) => a.netMs)}::bigint[],
      ${col((a) => a.paidBreakMs)}::bigint[],
      ${col((a) => a.unpaidBreakMs)}::bigint[],
      ${col((a) => a.unclassifiedBreakMs)}::bigint[],
      ${col((a) => a.overlapStatus)}::text[],
      ${col((a) => a.overlapAuthorizationIds.join(','))}::text[],
      ${col((a) => a.ambiguous)}::boolean[],
      ${col((a) => a.declaredAssignmentId)}::uuid[],
      ${col((a) => a.decision?.id ?? null)}::uuid[]
    ) AS x(id, local_date, session_id, role, assignment_id, program_id, occurrence_id,
           occurrence_revision, coverage_assignment_id, coverage_revision, release_requests,
           segment_start_at, segment_end_at, fingerprint, policy_revision_id, start_at, end_at,
           net_ms, paid_break_ms, unpaid_break_ms, unclassified_break_ms, overlap_status, auth_ids,
           ambiguous, declared_assignment_id, allocation_decision_id)`;
}

/** One statement for every assignment-day of the window (never deleted; upserted). */
async function upsertAssignmentDays(
  tx: Tx,
  personId: string,
  rows: readonly AssignmentDayResult[],
  at: Date,
): Promise<void> {
  if (rows.length === 0) return;
  const v = (r: AssignmentDayResult, n: number) =>
    r.state === 'FULL' || r.state === 'PROVISIONAL' ? n : null;
  await tx.$executeRaw`
    INSERT INTO attendance_day_assignments (person_id, local_date, assignment_id, derivation_state,
      derivation_version, derivation_hash, underivable_code, attributed_ms, attributed_scheduled_ms,
      paid_break_ms, unpaid_break_ms, presence_expected_count, presence_confirmed_count,
      presence_flagged_count, derived_at, created_at, updated_at)
    SELECT ${personId}::uuid, x.local_date, x.assignment_id, x.state::attendance_day_derivation_state,
      ${DERIVATION_VERSION}::smallint, decode(x.hash, 'hex'), x.code, x.attributed, x.scheduled,
      x.paid, x.unpaid, x.expected, x.confirmed, x.flagged, ${at}::timestamptz, ${at}::timestamptz,
      ${at}::timestamptz
    FROM unnest(
      ${rows.map((r) => r.date)}::date[],
      ${rows.map((r) => r.assignmentId)}::uuid[],
      ${rows.map((r) => r.state)}::text[],
      ${rows.map((r) => r.hash?.toString('hex') ?? null)}::text[],
      ${rows.map((r) => r.underivableCode)}::text[],
      ${rows.map((r) => v(r, r.attributedMs))}::bigint[],
      ${rows.map((r) => v(r, r.attributedScheduledMs))}::bigint[],
      ${rows.map((r) => v(r, r.paidBreakMs))}::bigint[],
      ${rows.map((r) => v(r, r.unpaidBreakMs))}::bigint[],
      ${rows.map((r) => v(r, r.presenceExpected))}::int[],
      ${rows.map((r) => v(r, r.presenceConfirmed))}::int[],
      ${rows.map((r) => v(r, r.presenceFlagged))}::int[]
    ) AS x(local_date, assignment_id, state, hash, code, attributed, scheduled, paid, unpaid,
           expected, confirmed, flagged)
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

/** Q4 for segment classifications, every fully evaluated date in one statement. */
async function supersedeStaleSegments(
  tx: Tx,
  personId: string,
  dates: readonly string[],
  keep: readonly string[],
  hashes: ReadonlyMap<string, Buffer | null>,
  now: Date,
): Promise<void> {
  if (dates.length === 0) return;
  await tx.$executeRaw`
    UPDATE attendance_exceptions x
    SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz,
        superseded_reason = 'CAUSE_NO_LONGER_DERIVED',
        superseded_derivation_hash = decode(h.hash, 'hex'),
        version = x.version + 1, updated_at = ${now}::timestamptz
    FROM unnest(${[...dates]}::date[], ${dates.map((d) => hashes.get(d)?.toString('hex') ?? null)}::text[]) AS h(d, hash)
    WHERE x.person_id = ${personId}::uuid AND x.derivation_owner_date = h.d AND x.status = 'OPEN'
      AND x.type::text = ANY(${[...SEGMENT_TYPES]}::text[])
      AND NOT (x.dedupe_key = ANY(${[...keep]}::text[]))`;
}

/**
 * The 4.3B physical projection (physical version 1) of an owner date's sessions, computed from
 * the rows the derivation already read under the Person lock: the same semantics as
 * `recomputePhysicalDay` (sessions of the start date, VOID excluded; closed sessions' elapsed
 * time floored to whole minutes of the total; breaks counted, closed breaks' elapsed time,
 * unclassified; OPEN, UNRESOLVED and open-break flags).
 */
export function physicalProjection(sessions: readonly SessionFact[]) {
  const closed = sessions.filter((x) => x.status === 'CLOSED' && x.end !== null);
  const breaks = sessions.flatMap((x) => x.breaks);
  return {
    sessionCount: sessions.length,
    closedSessionCount: closed.length,
    physicalMinutes: Math.floor(closed.reduce((t, x) => t + (x.end! - x.start), 0) / 60_000),
    breakCount: breaks.length,
    breakMinutes: Math.floor(
      breaks.filter((b) => b.end !== null).reduce((t, b) => t + (b.end! - b.start), 0) / 60_000,
    ),
    openSession: sessions.some((x) => x.status === 'OPEN'),
    unresolvedSession: sessions.some((x) => x.status === 'UNRESOLVED'),
    openBreak: breaks.some((b) => b.end === null),
  };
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
  const watermark = await inputWatermark(tx, personId, center);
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
  const result = deriveWindow(inputs, loaded.existingAssignmentDays);
  // Review F3: nothing the Person lock does not serialize changed while the inputs were read.
  if ((await inputWatermark(tx, personId, center)) !== watermark) {
    throw Object.assign(new Error('derivation inputs changed while they were read'), {
      code: 'DERIVATION_INPUT_CHANGED',
    });
  }

  for (const o of result.owners) {
    // The physical projection (4.3B semantics, physical version 1) and the full derivation of
    // the owner date, in one row write.
    const physical = physicalProjection(inputs.sessions.filter((x) => x.ownerDate === o.date));
    await tx.$executeRaw`
      DELETE FROM attendance_allocations WHERE person_id = ${personId}::uuid AND owner_date = ${o.date}::date`;
    const full = o.state !== 'UNDERIVABLE';
    const n = (v: number) => (full ? v : null);
    await tx.$executeRaw`
      INSERT INTO attendance_days (person_id, local_date, physical_version, derivation_state,
        session_count, closed_session_count, physical_minutes, break_count, break_minutes,
        open_session, unresolved_session, open_break, computed_at, created_at, updated_at,
        derivation_version, derivation_hash, derived_at, underivable_code, physical_ms, net_unique_ms,
        unique_scheduled_ms, unscheduled_ms, ambiguous_ms, break_paid_ms, break_unpaid_ms,
        break_mixed_ms, break_unclassified_ms, presence_expected_count, presence_confirmed_count,
        presence_flagged_count)
      VALUES (${personId}::uuid, ${o.date}::date, ${PHYSICAL_VERSION}::smallint,
        ${o.state}::attendance_day_derivation_state, ${physical.sessionCount},
        ${physical.closedSessionCount}, ${physical.physicalMinutes}, ${physical.breakCount},
        ${physical.breakMinutes}, ${physical.openSession}, ${physical.unresolvedSession},
        ${physical.openBreak}, ${at}::timestamptz, ${at}::timestamptz, ${at}::timestamptz,
        ${DERIVATION_VERSION}::smallint, ${o.hash}, ${at}::timestamptz, ${o.underivableCode},
        ${n(o.physicalMs)}::bigint, ${n(o.netUniqueMs)}::bigint, ${n(o.uniqueScheduledMs)}::bigint,
        ${n(o.unscheduledMs)}::bigint, ${n(o.ambiguousMs)}::bigint, ${n(o.breakPaidMs)}::bigint,
        ${n(o.breakUnpaidMs)}::bigint, ${n(o.breakMixedMs)}::bigint,
        ${n(o.breakUnclassifiedMs)}::bigint, ${n(o.presenceExpected)}::int,
        ${n(o.presenceConfirmed)}::int, ${n(o.presenceFlagged)}::int)
      ON CONFLICT (person_id, local_date) DO UPDATE SET
        physical_version = EXCLUDED.physical_version, derivation_state = EXCLUDED.derivation_state,
        session_count = EXCLUDED.session_count, closed_session_count = EXCLUDED.closed_session_count,
        physical_minutes = EXCLUDED.physical_minutes, break_count = EXCLUDED.break_count,
        break_minutes = EXCLUDED.break_minutes, open_session = EXCLUDED.open_session,
        unresolved_session = EXCLUDED.unresolved_session, open_break = EXCLUDED.open_break,
        computed_at = EXCLUDED.computed_at, updated_at = EXCLUDED.updated_at,
        derivation_version = EXCLUDED.derivation_version, derivation_hash = EXCLUDED.derivation_hash,
        derived_at = EXCLUDED.derived_at, underivable_code = EXCLUDED.underivable_code,
        physical_ms = EXCLUDED.physical_ms, net_unique_ms = EXCLUDED.net_unique_ms,
        unique_scheduled_ms = EXCLUDED.unique_scheduled_ms, unscheduled_ms = EXCLUDED.unscheduled_ms,
        ambiguous_ms = EXCLUDED.ambiguous_ms, break_paid_ms = EXCLUDED.break_paid_ms,
        break_unpaid_ms = EXCLUDED.break_unpaid_ms, break_mixed_ms = EXCLUDED.break_mixed_ms,
        break_unclassified_ms = EXCLUDED.break_unclassified_ms,
        presence_expected_count = EXCLUDED.presence_expected_count,
        presence_confirmed_count = EXCLUDED.presence_confirmed_count,
        presence_flagged_count = EXCLUDED.presence_flagged_count`;
    if (!full) continue;
    await insertAllocations(tx, personId, o.date, o.allocations, at);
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
  const segmentHashes = new Map<string, Buffer | null>();
  for (const d of result.segmentExceptionDates) {
    const own = ownerHashes.get(d) ?? null;
    const day = result.assignmentDays
      .filter((r) => r.date === d && r.hash !== null)
      .sort((x, y) => x.assignmentId.localeCompare(y.assignmentId))[0]?.hash;
    segmentHashes.set(d, own ?? day ?? null);
  }
  await raiseAll(tx, personId, result.segmentExceptions, at);
  await supersedeStaleSegments(
    tx,
    personId,
    // Every fully evaluated date of the window, with its causal derivation (Q4; review N1):
    // the owner day's hash, or else the hash of an assignment-day this window rebuilt.
    result.segmentExceptionDates.filter((d) => segmentHashes.get(d)),
    result.segmentExceptions.map((e) => e.dedupe),
    segmentHashes,
    at,
  );

  await upsertAssignmentDays(tx, personId, result.assignmentDays, at);

  if (inputs.owners.some((d) => loaded.openPromptDates.has(d))) {
    await supersedeCancelledPrompts(tx, personId, inputs.owners, inputs.segments, ownerHashes, at);
  }
  // Batch 4.4 (4.4-Q1): live presence confirmations are compared with the current published
  // state in the same transaction as the acknowledgement (only dates that have any). Batch 4.5P
  // (C1): with the responsibilities the window already computed for the date (every owner date
  // lies inside the window's presence range; an occurrence's segments share its date).
  for (const d of inputs.owners) {
    if (loaded.confirmationDates.has(d)) {
      await reconcilePresence(
        tx,
        personId,
        d,
        at,
        loaded.presence.filter((r) => r.localDate === d),
      );
    }
  }
  // Imam PRESENCE exception, Stage 1 (D1, D6): a missed-confirmation prompt that TIMED coverage
  // suppressed is raised once that coverage is removed (a correction, void or missing clock-out).
  // After every result above is stored and read from nothing it wrote: results and hashes are
  // unchanged (D7).
  const owned = loaded.presence.filter((r) => loaded.owners.includes(r.localDate));
  if (owned.length > 0) await reevaluatePresencePrompts(tx, personId, owned, at);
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
