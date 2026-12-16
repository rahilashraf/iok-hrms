import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { lockLatePersonsNowait } from './person-locks.js';

type Tx = Prisma.TransactionClient;
/** Any client that can run raw SQL (a transaction, or the service for unlocked previews). */
type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 4.5B-1 (OPEN-DECISIONS §0j; P4-D20 option B; Q1, Q6–Q9): what a schedule change means
 * for attendance evidence.
 *
 * **Material facts.** The derivation (4.5A) reads, for each occurrence, its published liveness
 * and interval, its holder (assignment and Person, frozen program and position, work location),
 * its organization-managed slot, its published releases (RELEASED only: an EXPLORING request
 * never releases the holder) and its published CONFIRMED coverage (substitute, interval, the
 * coverage row). The *material fingerprint* of an occurrence is exactly that, canonical. Labels,
 * notes and revision numbers are not part of it (R-4.4-1): a cosmetic republication, or a
 * discard that restores the published values, changes no fingerprint and enqueues nothing.
 *
 * **Spans.** The (Person, interval) pairs a fingerprint makes someone responsible for: the
 * holder over the occurrence interval while it is live, and each confirmed substitute over the
 * coverage interval. Old and new spans together say whose attendance a change can affect.
 *
 * **Evidence-or-projection-bearing (EPB) Person-days.** For a span: the owner dates of the
 * Person's non-void timed sessions overlapping it (a session is owned by its start date, and
 * `horizon_at <= start_at + 24 h` is a database CHECK, so a 24-hour look-back is exact), and the
 * dates around it on which the Person already has derived assignment-days. Only EPB days are
 * requested: an empty day gets no row (4.5A materializes only days with evidence, a request or
 * an earlier row).
 */

export interface Span {
  readonly occurrenceId: string;
  readonly personId: string;
  readonly start: Date;
  readonly end: Date;
}

interface Facts {
  readonly live: boolean;
  readonly s: string | null;
  readonly e: string | null;
  readonly p: string | null;
  readonly cov: readonly [string, string, string, string, string][];
}

export interface FactsSnapshot {
  /** Occurrence id → canonical material fingerprint text. */
  readonly keys: ReadonlyMap<string, string>;
  /** Occurrence id → its spans. */
  readonly spans: ReadonlyMap<string, readonly Span[]>;
}

function snapshotOf(rows: readonly { id: string; facts: string }[]): FactsSnapshot {
  const keys = new Map<string, string>();
  const spans = new Map<string, Span[]>();
  for (const r of rows) {
    keys.set(r.id, r.facts);
    const f = JSON.parse(r.facts) as Facts;
    const list: Span[] = [];
    if (f.live && f.p && f.s && f.e) {
      list.push({ occurrenceId: r.id, personId: f.p, start: new Date(f.s), end: new Date(f.e) });
    }
    for (const [, , personId, start, end] of f.cov) {
      list.push({ occurrenceId: r.id, personId, start: new Date(start), end: new Date(end) });
    }
    spans.set(r.id, list);
  }
  return { keys, spans };
}

/** The occurrences a publication of these subjects touches (duties, and those of its items). */
export async function touchedOccurrences(
  reader: Reader,
  input: {
    readonly occurrenceIds: readonly string[];
    readonly requirementIds?: readonly string[];
    readonly coverageIds?: readonly string[];
    readonly slotIds?: readonly string[];
  },
): Promise<string[]> {
  const occ = [...input.occurrenceIds];
  const req = [...(input.requirementIds ?? [])];
  const cov = [...(input.coverageIds ?? [])];
  const slot = [...(input.slotIds ?? [])];
  if (occ.length + req.length + cov.length + slot.length === 0) return [];
  const rows = await reader.$queryRaw<{ id: string }[]>`
    SELECT unnest(${occ}::uuid[]) AS id
    UNION SELECT occurrence_id FROM coverage_requirements WHERE id = ANY(${req}::uuid[])
    UNION SELECT occurrence_id FROM coverage_assignments WHERE id = ANY(${cov}::uuid[])
    UNION SELECT id FROM shift_occurrences WHERE slot_id = ANY(${slot}::uuid[])
    ORDER BY id`;
  return rows.map((r) => r.id);
}

/** The PUBLISHED material facts of these occurrences (what employees and the derivation see). */
export async function publishedFacts(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<FactsSnapshot> {
  if (occurrenceIds.length === 0) return snapshotOf([]);
  const rows = await reader.$queryRaw<{ id: string; facts: string }[]>`
    SELECT o.id, json_build_object(
      'live', coalesce(o.published_live, false) AND r.revision IS NOT NULL,
      's', o.published_start_at, 'e', o.published_end_at,
      'a', r.assignment_id, 'p', r.person_id, 'loc', r.work_location_id,
      'prog', r.program_id, 'pos', r.position_id,
      'slot', (SELECT sr.management FROM responsibility_slots s
               JOIN responsibility_slot_revisions sr ON sr.slot_id = s.id AND sr.revision = s.published_revision
               WHERE s.id = o.slot_id),
      'rel', coalesce((SELECT json_agg(json_build_array(q.id, q.published_start_at, q.published_end_at)
                                       ORDER BY q.id)
                       FROM coverage_requirements q
                       WHERE q.occurrence_id = o.id AND q.published_revision IS NOT NULL
                         AND q.published_release_state = 'RELEASED'), '[]'::json),
      'cov', coalesce((SELECT json_agg(json_build_array(c.id, cr.substitute_assignment_id,
                                                        cr.substitute_person_id, cr.start_at, cr.end_at)
                                       ORDER BY c.id)
                       FROM coverage_assignments c
                       JOIN coverage_assignment_revisions cr
                         ON cr.coverage_id = c.id AND cr.revision = c.published_revision
                       WHERE c.occurrence_id = o.id AND c.published_status = 'CONFIRMED'), '[]'::json)
    )::text AS facts
    FROM shift_occurrences o
    LEFT JOIN shift_occurrence_revisions r
      ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE o.id = ANY(${[...occurrenceIds]}::uuid[])
    ORDER BY o.id`;
  return snapshotOf(rows);
}

/**
 * The material facts these occurrences WOULD have if every pending change of theirs (the duty,
 * its requests and its coverage) were published now: the working copies, with draft coverage
 * confirmed by the publication (the publication confirms `DRAFT` coverage).
 */
export async function workingFacts(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<FactsSnapshot> {
  if (occurrenceIds.length === 0) return snapshotOf([]);
  const rows = await reader.$queryRaw<{ id: string; facts: string }[]>`
    SELECT o.id, json_build_object(
      'live', o.status <> 'CANCELLED',
      's', o.start_at, 'e', o.end_at,
      'a', o.assignment_id, 'p', o.person_id, 'loc', o.work_location_id,
      'prog', o.program_id, 'pos', o.position_id,
      'slot', (SELECT s.management FROM responsibility_slots s WHERE s.id = o.slot_id),
      'rel', coalesce((SELECT json_agg(json_build_array(q.id, q.start_at, q.end_at) ORDER BY q.id)
                       FROM coverage_requirements q
                       WHERE q.occurrence_id = o.id AND q.release_state = 'RELEASED'), '[]'::json),
      'cov', coalesce((SELECT json_agg(json_build_array(c.id, c.substitute_assignment_id,
                                                        c.substitute_person_id, c.start_at, c.end_at)
                                       ORDER BY c.id)
                       FROM coverage_assignments c
                       WHERE c.occurrence_id = o.id AND c.status IN ('CONFIRMED', 'DRAFT')), '[]'::json)
    )::text AS facts
    FROM shift_occurrences o
    WHERE o.id = ANY(${[...occurrenceIds]}::uuid[])
    ORDER BY o.id`;
  return snapshotOf(rows);
}

/** Occurrences whose fingerprint differs between the two snapshots (absent counts as differing). */
export function materiallyChanged(before: FactsSnapshot, after: FactsSnapshot): string[] {
  const ids = new Set([...before.keys.keys(), ...after.keys.keys()]);
  return [...ids].filter((id) => before.keys.get(id) !== after.keys.get(id)).sort();
}

/** The old and new spans of these occurrences. */
export function spansOf(ids: readonly string[], ...snapshots: readonly FactsSnapshot[]): Span[] {
  const out: Span[] = [];
  for (const id of ids) for (const s of snapshots) out.push(...(s.spans.get(id) ?? []));
  return out;
}

/** The Persons of these spans. */
export const spanPersons = (spans: readonly Span[]): string[] =>
  [...new Set(spans.map((s) => s.personId))].sort();

/**
 * Of these occurrences, those with attendance EVIDENCE that a material change would affect: a
 * non-void timed session of a span's Person overlapping the span (any status: an open session
 * is evidence too), or a live presence confirmation of the occurrence. Projections alone are
 * not evidence (they are re-derived, never acknowledged). Read-only.
 */
export async function occurrencesWithEvidence(
  reader: Reader,
  occurrenceIds: readonly string[],
  spans: readonly Span[],
): Promise<string[]> {
  if (occurrenceIds.length === 0) return [];
  const rows = await reader.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT x.occ AS id
    FROM unnest(${spans.map((s) => s.occurrenceId)}::uuid[], ${spans.map((s) => s.personId)}::uuid[],
                ${spans.map((s) => s.start)}::timestamptz[], ${spans.map((s) => s.end)}::timestamptz[])
      AS x(occ, person_id, s, e)
    WHERE EXISTS (
      SELECT 1 FROM timed_sessions t
      WHERE t.person_id = x.person_id AND t.status <> 'VOID'
        AND t.start_at < x.e AND t.start_at > x.s - interval '24 hours'
        AND coalesce(t.end_at, t.horizon_at) > x.s)
    UNION
    SELECT DISTINCT p.occurrence_id FROM presence_confirmations p
    WHERE p.occurrence_id = ANY(${[...occurrenceIds]}::uuid[]) AND p.status IN ('CONFIRMED', 'FLAGGED')
    ORDER BY id`;
  return rows.map((r) => r.id);
}

/** A Person-day to (re)derive. */
export interface PersonDay {
  readonly personId: string;
  readonly date: string;
}

/**
 * The EPB Person-days of these spans (see the module comment). Read-only; the caller holds the
 * spans' Persons, so no evidence of theirs can appear or change before it commits.
 */
export async function epbDaysOfSpans(reader: Reader, spans: readonly Span[]): Promise<PersonDay[]> {
  if (spans.length === 0) return [];
  const rows = await reader.$queryRaw<{ person_id: string; local_date: Date }[]>`
    WITH x AS (
      SELECT * FROM unnest(${spans.map((s) => s.personId)}::uuid[],
                           ${spans.map((s) => s.start)}::timestamptz[],
                           ${spans.map((s) => s.end)}::timestamptz[]) AS x(person_id, s, e)
    )
    SELECT DISTINCT y.person_id, y.local_date FROM (
      SELECT t.person_id, t.local_date FROM x JOIN timed_sessions t
        ON t.person_id = x.person_id AND t.status <> 'VOID'
       AND t.start_at < x.e AND t.start_at > x.s - interval '24 hours'
       AND coalesce(t.end_at, t.horizon_at) > x.s
      UNION
      SELECT a.person_id, a.local_date FROM x JOIN attendance_day_assignments a
        ON a.person_id = x.person_id
       AND a.local_date BETWEEN attendance_local_date(x.s) - 1 AND attendance_local_date(x.e)
    ) y
    ORDER BY y.person_id, y.local_date`;
  return rows.map((r) => ({
    personId: r.person_id,
    date: r.local_date.toISOString().slice(0, 10),
  }));
}

/**
 * Inserts or advances the durable recompute request of each Person-day, in ONE statement
 * (distinct rows, ascending, so each pending request's generation advances exactly once and two
 * producers never lock request rows in opposite orders). Returns the number of Person-days.
 */
export async function upsertRequests(
  tx: Tx,
  days: readonly PersonDay[],
  reason:
    | 'PUBLICATION'
    | 'OVERLAP_AUTHORIZED'
    | 'OVERLAP_REVOKED'
    | 'ASSIGNMENT_CHANGED'
    | 'POLICY_CHANGED'
    | 'ALLOCATION_DECISION',
  sourceRef: string | null,
  at: Date,
): Promise<number> {
  const unique = [...new Map(days.map((d) => [`${d.personId}|${d.date}`, d])).values()].sort(
    (a, b) => a.personId.localeCompare(b.personId) || a.date.localeCompare(b.date),
  );
  if (unique.length === 0) return 0;
  await tx.$executeRaw`
    INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref, created_at)
    SELECT x.id, x.person_id, x.local_date, ${reason}::attendance_recompute_reason,
           ${sourceRef}::uuid, ${at}::timestamptz
    FROM unnest(${unique.map(() => uuid7(at.getTime()))}::uuid[],
                ${unique.map((d) => d.personId)}::uuid[],
                ${unique.map((d) => d.date)}::date[]) WITH ORDINALITY AS x(id, person_id, local_date, n)
    ORDER BY x.n
    ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE
      SET physical_generation = attendance_recompute_requests.physical_generation + 1,
          physical_next_attempt_at = NULL`;
  return unique.length;
}

/**
 * Batch 4.5B-1: the generalized publication hook (replaces the 4.4 presence-only hook; P4-D20
 * option B). Called by `writePublication` inside the publication transaction, after the
 * published state was written, with the facts captured before the write.
 *
 * - **Presence (4.4, unchanged):** every Person-day with a live confirmation of anything this
 *   publication touched is requested, whether or not the change is material (4.4-Q1), except
 *   for a discard (nothing a Person must do changes).
 * - **Timed and projections (4.5B-1):** for each occurrence whose material fingerprint changed,
 *   the EPB Person-days of its old and new spans: original holders, released and reassigned
 *   duties, cancellations, re-timings and substitutes, overnight included.
 *
 * Every Person involved is locked FIRST — `NOWAIT`, because the caller holds duty and coverage
 * rows: every caller pre-locks them (CONCURRENCY rule R1), so normally this is a no-op re-lock;
 * a Person nobody pre-locked who is busy refuses the publication for a retry (`409 CONFLICT`,
 * everything rolled back) instead of risking a lock cycle. Holding them, the evidence read next
 * cannot change before this transaction commits. Returns the number of Person-days requested.
 */
export async function requestPublicationRederivation(
  tx: Tx,
  input: {
    readonly before: FactsSnapshot;
    readonly after: FactsSnapshot;
    readonly touched: readonly string[];
    readonly presence: boolean;
    readonly publicationId: string;
    readonly at: Date;
  },
): Promise<number> {
  const changed = materiallyChanged(input.before, input.after);
  const spans = spansOf(changed, input.before, input.after);
  let presenceRows =
    input.presence && input.touched.length > 0
      ? await tx.$queryRaw<{ person_id: string; local_date: Date }[]>`
          SELECT DISTINCT p.person_id, p.occurrence_local_date AS local_date
          FROM presence_confirmations p
          WHERE p.status IN ('CONFIRMED', 'FLAGGED')
            AND p.occurrence_id = ANY(${[...input.touched]}::uuid[])`
      : [];
  const persons = new Set([...spanPersons(spans), ...presenceRows.map((r) => r.person_id)]);
  if (persons.size === 0) return 0;
  const busy =
    'Attendance was recorded for this schedule while it was being published. Please publish again.';
  await lockLatePersonsNowait(tx, persons, busy);
  // Review L2: a confirmation by a Person nobody pre-locked may have committed between the read
  // above and the lock; read again, and lock (NOWAIT) anyone new before using the rows.
  if (input.presence && input.touched.length > 0) {
    presenceRows = await tx.$queryRaw<{ person_id: string; local_date: Date }[]>`
      SELECT DISTINCT p.person_id, p.occurrence_local_date AS local_date
      FROM presence_confirmations p
      WHERE p.status IN ('CONFIRMED', 'FLAGGED')
        AND p.occurrence_id = ANY(${[...input.touched]}::uuid[])`;
    await lockLatePersonsNowait(
      tx,
      presenceRows.map((r) => r.person_id).filter((p) => !persons.has(p)),
      busy,
    );
  }
  const days: PersonDay[] = [
    ...presenceRows.map((r) => ({
      personId: r.person_id,
      date: r.local_date.toISOString().slice(0, 10),
    })),
    ...(await epbDaysOfSpans(tx, spans)),
  ];
  return upsertRequests(tx, days, 'PUBLICATION', input.publicationId, input.at);
}

/**
 * Persons a change to these occurrences can make responsible or relieve: their holders (working
 * and published) and the substitutes of their coverage (any state). Publication paths lock them
 * before any duty or coverage row (Q1). Read before the locks; holders and substitutes of an
 * existing row never change (a holder change is a new duty, a substitute change new coverage).
 */
export async function occurrencePersons(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<string[]> {
  if (occurrenceIds.length === 0) return [];
  const rows = await reader.$queryRaw<{ id: string }[]>`
    SELECT o.person_id AS id FROM shift_occurrences o WHERE o.id = ANY(${[...occurrenceIds]}::uuid[])
    UNION SELECT r.person_id FROM shift_occurrences o
      JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
      WHERE o.id = ANY(${[...occurrenceIds]}::uuid[])
    UNION SELECT c.substitute_person_id FROM coverage_assignments c
      WHERE c.occurrence_id = ANY(${[...occurrenceIds]}::uuid[])
    ORDER BY id`;
  return rows.map((r) => r.id);
}

/** An inclusive local-date range; `null` is unbounded on that side. */
export interface DateRange {
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * Batch 4.5B-1 (Q7 requirement; AT31): the EPB Person-days of one Person within these date
 * ranges, each widened by one day on both sides (an overnight session is owned by the day
 * before; a window centred on a day rebuilds its neighbours). EPB here means any non-void timed
 * session, live presence confirmation, day row or assignment-day row of the Person on the date.
 * Bounded by the Person's own rows (indexed by Person and date), never an organization scan.
 */
export async function personEpbDays(
  reader: Reader,
  personId: string,
  ranges: readonly DateRange[],
): Promise<PersonDay[]> {
  if (ranges.length === 0) return [];
  const rows = await reader.$queryRaw<{ local_date: Date }[]>`
    WITH r AS (
      SELECT coalesce(f - 1, '-infinity'::date) AS f, coalesce(t + 1, 'infinity'::date) AS t
      FROM unnest(${ranges.map((x) => x.from)}::date[], ${ranges.map((x) => x.to)}::date[]) AS r(f, t)
    )
    SELECT s.local_date FROM timed_sessions s JOIN r ON s.local_date BETWEEN r.f AND r.t
    WHERE s.person_id = ${personId}::uuid AND s.status <> 'VOID'
    UNION SELECT p.occurrence_local_date FROM presence_confirmations p
      JOIN r ON p.occurrence_local_date BETWEEN r.f AND r.t
    WHERE p.person_id = ${personId}::uuid AND p.status IN ('CONFIRMED', 'FLAGGED')
    UNION SELECT d.local_date FROM attendance_days d JOIN r ON d.local_date BETWEEN r.f AND r.t
    WHERE d.person_id = ${personId}::uuid
    UNION SELECT a.local_date FROM attendance_day_assignments a JOIN r ON a.local_date BETWEEN r.f AND r.t
    WHERE a.person_id = ${personId}::uuid
    ORDER BY 1`;
  return rows.map((r) => ({ personId, date: r.local_date.toISOString().slice(0, 10) }));
}

/**
 * The date ranges an assignment change can affect (compare the old and new state; a range is
 * returned only for what changed): a moved start or end covers the days between the old and
 * new boundary; a cancellation the whole old period; a context change (program or position,
 * effective at `contextFrom`) every day from it on. Conservative: widened by one day each side
 * by {@link personEpbDays}.
 */
export function assignmentChangeRanges(
  before: { start: string; end: string | null; status: string },
  after: { start: string; end: string | null; status: string },
  contextFrom: string | null = null,
): DateRange[] {
  const out: DateRange[] = [];
  if (before.status !== after.status) {
    out.push({ from: before.start < after.start ? before.start : after.start, to: before.end });
  }
  if (before.start !== after.start) {
    out.push({
      from: before.start < after.start ? before.start : after.start,
      to: before.start < after.start ? after.start : before.start,
    });
  }
  if (before.end !== after.end) {
    const ends = [before.end, after.end];
    const finite = ends.filter((e): e is string => e !== null).sort();
    out.push({ from: finite[0] ?? null, to: ends.includes(null) ? null : (finite[1] ?? null) });
  }
  if (contextFrom !== null) out.push({ from: contextFrom, to: null });
  return out;
}

/**
 * Batch 4.5B-1: the recompute producer for a change that concerns one Person (an overlap
 * authorization created or revoked, an assignment or engagement change). The caller holds the
 * Person's lock (the 4.3B producer contract, unchanged), so no evidence of the Person can change
 * before it commits; the requests commit or roll back with the change itself. Returns the
 * number of Person-days requested.
 */
export async function requestPersonRederivation(
  tx: Tx,
  input: {
    readonly personId: string;
    readonly ranges: readonly DateRange[];
    readonly reason: 'OVERLAP_AUTHORIZED' | 'OVERLAP_REVOKED' | 'ASSIGNMENT_CHANGED';
    readonly sourceRef: string | null;
    readonly at: Date;
  },
): Promise<number> {
  const days = await personEpbDays(tx, input.personId, input.ranges);
  return upsertRequests(tx, days, input.reason, input.sourceRef, input.at);
}

/**
 * Batch 4.5B-1 (OPEN-DECISIONS §0i Q6, §0j Q3 — producer P1, an explicit exception to the
 * Person-lock producer contract: no Person serialization lock, only the KEY SHARE its foreign
 * key needs, taken ascending first): the narrow prospective policy-change producer.
 *
 * Policy revisions and bindings are prospective (`effective_from` after the organization's
 * today), so the only Person-days whose derivation can change are those dated on or after it:
 * days whose window reaches it (a day row up to two days before: a window rebuilds the
 * assignment-days two days on), sessions owned by the day before (they may run into it), and
 * pending requests on those dates (early presence confirmations not derived yet, and days a
 * consumer is deriving right now). They are found from the dated
 * rows (indexed by local date, so the selection is bounded by how few dated rows exist on or
 * after a future date, and the pending queue by date; never an organization scan), kept when the Person has an assignment the
 * changed target can resolve through (currently or in its context history; ORGANIZATION: all),
 * and requested in the policy transaction.
 *
 * **No Person serialization lock (P1).** The writer holds the binding-target advisory lock and
 * the policy row; it takes only the Persons' KEY SHARE (see below). Safety does not depend on
 * the Person lock:
 * the upsert waits on a request row the consumer holds and then inserts a NEW pending request
 * (the processed one is final), so a committed policy change is never hidden by an earlier
 * acknowledgement; a policy change committed while a window is read is caught by the
 * consumer's input watermark (bindings and revisions are in it: `DERIVATION_INPUT_CHANGED`,
 * nothing written, retried); the rows are written in one sorted statement; and a failure rolls
 * back the policy change and its requests together. Returns the number of Person-days.
 */
/**
 * Batch 4.5B-1 (re-review N1): the policy-change fence, an advisory transaction lock class.
 * The full-derivation consumer takes it SHARED before its Person lock; a policy producer takes
 * it EXCLUSIVE before reading its candidates. So no window is ever derived and acknowledged
 * with a policy that is about to change: either the consumer finished before the producer read
 * (its rows are then candidates), or it starts after the producer committed (and reads the new
 * policy). The consumer takes nothing else first, and a producer holding it waits only for
 * consumers that already hold it and never wait for the producer: no cycle.
 */
export const POLICY_FENCE_CLASS = 7430;

/**
 * Batch 4.6B PR-2: the Person-days a policy change effective from `effectiveFrom` for `targets`
 * can affect (the candidates of {@link requestPolicyRederivation}), ascending. The caller holds
 * the policy fence when the result must be stable against consumers.
 */
export async function policyRederivationCandidates(
  tx: Tx,
  effectiveFrom: string,
  targets: readonly { readonly level: string; readonly targetId: string }[],
): Promise<PersonDay[]> {
  if (targets.length === 0) return [];
  const rows = await tx.$queryRaw<{ person_id: string; local_date: Date }[]>`
    WITH t AS (
      SELECT * FROM unnest(${targets.map((x) => x.level)}::text[],
                           ${targets.map((x) => x.targetId)}::uuid[]) AS t(level, id)
    ), cand AS (
      SELECT person_id, local_date FROM attendance_days
      WHERE local_date >= ${effectiveFrom}::date - 2
      UNION
      SELECT person_id, local_date FROM timed_sessions
      WHERE local_date >= ${effectiveFrom}::date - 1 AND status <> 'VOID'
      -- Review M1: a pending request (an early presence confirmation's, or one a consumer is
      -- deriving right now whose day row is not committed yet). Upserting it waits for the
      -- consumer's row lock and then inserts a NEW pending request, so a policy change that
      -- commits after the consumer read its inputs is never hidden by its acknowledgement.
      UNION
      SELECT person_id, local_date FROM attendance_recompute_requests
      WHERE processed_at IS NULL AND local_date >= ${effectiveFrom}::date - 2
    )
    SELECT DISTINCT c.person_id, c.local_date FROM cand c
    WHERE EXISTS (SELECT 1 FROM t WHERE t.level = 'ORGANIZATION')
       OR EXISTS (
         SELECT 1 FROM assignments a JOIN t ON
           (t.level = 'ASSIGNMENT' AND a.id = t.id)
           OR (t.level = 'POSITION' AND (a.position_id = t.id OR EXISTS (
                 SELECT 1 FROM assignment_context_history h
                 WHERE h.assignment_id = a.id AND h.position_id = t.id)))
           OR (t.level = 'PROGRAM' AND (a.program_id = t.id OR EXISTS (
                 SELECT 1 FROM assignment_context_history h
                 WHERE h.assignment_id = a.id AND h.program_id = t.id)))
         WHERE a.person_id = c.person_id)
    ORDER BY c.person_id, c.local_date`;
  return rows.map((r) => ({
    personId: r.person_id,
    date: r.local_date.toISOString().slice(0, 10),
  }));
}

/** Takes the policy-change fence exclusively (re-entrant within the transaction). */
export async function takePolicyFence(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS fenced FROM pg_advisory_xact_lock(${POLICY_FENCE_CLASS}::int, 1)`;
}

export async function requestPolicyRederivation(
  tx: Tx,
  input: {
    readonly effectiveFrom: string;
    readonly targets: readonly { readonly level: string; readonly targetId: string }[];
    readonly sourceRef: string;
    readonly at: Date;
  },
): Promise<number> {
  return (await requestPolicyRederivationDays(tx, input)).length;
}

/** {@link requestPolicyRederivation}, returning the Person-days requested (ascending). */
export async function requestPolicyRederivationDays(
  tx: Tx,
  input: {
    readonly effectiveFrom: string;
    readonly targets: readonly { readonly level: string; readonly targetId: string }[];
    readonly sourceRef: string;
    readonly at: Date;
  },
): Promise<PersonDay[]> {
  if (input.targets.length === 0) return [];
  await takePolicyFence(tx);
  const days = await policyRederivationCandidates(tx, input.effectiveFrom, input.targets);
  if (days.length === 0) return [];
  // The P1 ordering proof (4.5B-1 finding PB1). Inserting a request takes a KEY SHARE lock on
  // its Person (the foreign key). Taken implicitly, row by row, it can interleave with request
  // rows this transaction already holds: a publication holding two Persons FOR UPDATE and
  // upserting one of their requests would wait for this transaction, while this transaction
  // waits for the other Person — a cycle. So every Person's KEY SHARE is taken FIRST, ascending,
  // in one statement, before any request row. KEY SHARE never conflicts with the attendance
  // actors' FOR NO KEY UPDATE (capture, consumer, jobs): they are never blocked. It waits only
  // for a FOR UPDATE writer (Phase 2, publication), which never waits for policy rows. Such a
  // writer locks Persons ascending within one statement, but a publication may lock a further
  // ascending batch later (its M1 and presence rounds), so a cycle on Person locks alone is
  // possible in principle (review L1): PostgreSQL then aborts one transaction, and the policy
  // writer maps it to a retryable 409 (mapPolicyDatabaseError), nothing written.
  await tx.$queryRaw`
    SELECT id FROM persons WHERE id = ANY(${[...new Set(days.map((d) => d.personId))]}::uuid[])
    ORDER BY id FOR KEY SHARE`;
  await upsertRequests(tx, days, 'POLICY_CHANGED', input.sourceRef, input.at);
  return days;
}
