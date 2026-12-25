import type { AttendancePolicyRules } from '@iok/contracts';
import { contextAt } from '../attendance/assignment-context.js';
import { fromDbDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  type PolicyFacts,
  datesBetween,
  loadPolicyAssignmentRows,
  loadPolicyFacts,
  nextDate,
  previousDate,
  resolveFromFacts,
} from '../attendance/policy-resolution.js';
import {
  PRESENCE_FINGERPRINT_VERSION,
  type PresenceResponsibility,
  presenceFingerprint,
  presenceResponsibilities,
} from '../attendance-presence/presence-responsibilities.js';
import { forPerson } from '../scheduling/expected-work.js';

type Tx = Prisma.TransactionClient;

/**
 * Batch 4.5A: everything one derivation window reads, loaded in a fixed number of statements
 * inside the consumer's transaction, under the Person lock (every producer of these inputs for
 * this Person serializes on the same lock, so the snapshot is consistent). Plain reads only: no
 * row of another table is locked, so the derivation never takes a lock after the Person row.
 */

export type BreakClass = 'PAID' | 'UNPAID';

export interface BreakFact {
  readonly id: string;
  readonly start: number;
  readonly end: number | null;
}

export interface SessionFact {
  readonly id: string;
  /** The session's attribution date (S6): the owner of its allocations. */
  readonly ownerDate: string;
  readonly status: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
  readonly start: number;
  readonly end: number | null;
  /** The latest instant the session can cover while it has no end (AI3; ≤ start + 24 h). */
  readonly horizon: number;
  readonly startEventId: string;
  readonly endEventId: string | null;
  readonly rulesRevisionId: string;
  readonly breaks: readonly BreakFact[];
  /** The work locations of the kiosks that recorded the start and end (null: manual or none). */
  readonly startLocationId: string | null;
  readonly endLocationId: string | null;
  /** P4-D15: the employee's declaration on the clock-in, a review hint only. */
  readonly declaredAssignmentId: string | null;
}

export type SegmentResolution =
  | {
      readonly ok: true;
      readonly revisionId: string;
      readonly mode: 'TIMED' | 'PRESENCE' | 'NONE';
      readonly classification: BreakClass | null;
      readonly graceLateMinutes: number | null;
      readonly graceEarlyMinutes: number | null;
    }
  | { readonly ok: false; readonly code: string };

/** One published segment of the Person's own (ORIGINAL or COVERAGE), with its policy. */
export interface SegmentFact {
  /** A stable identity of this piece: role, occurrence, coverage and interval. */
  readonly key: string;
  readonly role: 'ORIGINAL' | 'COVERAGE';
  readonly occurrenceId: string;
  readonly occurrenceRevision: number;
  readonly assignmentId: string;
  /** The occurrence's frozen published program (never a current value). */
  readonly programId: string;
  readonly workLocationId: string | null;
  readonly slotId: string | null;
  readonly coverageAssignmentId: string | null;
  readonly coverageRevision: number | null;
  readonly releaseRequests: readonly { readonly id: string; readonly revision: number }[];
  readonly localDate: string;
  readonly start: number;
  readonly end: number;
  /** The accepted 4.4 semantic fingerprint (version 1) of this piece. */
  readonly fingerprint: Buffer;
  readonly resolution: SegmentResolution;
}

export interface AuthorizationFact {
  readonly id: string;
  readonly assignmentA: string;
  readonly assignmentB: string;
  readonly programA: string;
  readonly programB: string;
  readonly kind: 'STANDING' | 'TEMPORARY' | 'ONE_TIME';
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly approverScope: 'ORGANIZATION' | 'PROGRAM';
  readonly approvedAt: number;
  readonly revokedAt: number | null;
  readonly occurrences: ReadonlyMap<string, { readonly start: number; readonly end: number }>;
  readonly coverages: ReadonlyMap<string, { readonly start: number; readonly end: number }>;
}

export interface StoredAllocation {
  readonly ownerDate: string;
  readonly localDate: string;
  readonly sessionId: string;
  readonly role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED' | 'DECIDED';
  readonly assignmentId: string | null;
  /** Phase 4.6C: the decision a DECIDED allocation applies. */
  readonly allocationDecisionId: string | null;
  readonly occurrenceId: string | null;
  readonly coverageAssignmentId: string | null;
  readonly segmentStart: number | null;
  readonly segmentEnd: number | null;
  readonly segmentFingerprint: Buffer | null;
  readonly policyRevisionId: string | null;
  readonly start: number;
  readonly end: number;
  readonly netMs: number;
  readonly paidBreakMs: number;
  readonly unpaidBreakMs: number;
  readonly overlapStatus: 'NONE' | 'AUTHORIZED' | 'UNAUTHORIZED';
  readonly overlapAuthorizationIds: readonly string[];
}

export interface AssignmentFact {
  readonly id: string;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly status: string;
  /** Phase 4.6C (C3): a volunteer engagement's assignment never receives allocation decisions. */
  readonly volunteer: boolean;
}

/**
 * Phase 4.6C: a CURRENT allocating decision (no successor, an assignment) of the Person whose
 * interval overlaps the window's owner sessions. Decisions are written under the Person lock the
 * derivation holds, so they need no watermark.
 */
export interface DecisionFact {
  readonly id: string;
  readonly assignmentId: string;
  readonly sessionId: string;
  readonly ownerDate: string;
  readonly start: number;
  readonly end: number;
}

export interface WindowInputs {
  readonly personId: string;
  readonly timeZone: string;
  /** The request date the window is centred on. */
  readonly center: string;
  /** Owner dates derived (and acknowledged) in this window: center − 1 … center + 1. */
  readonly owners: readonly string[];
  /** Assignment-day dates rebuilt: center − 2 … center + 2. */
  readonly aggregateDates: readonly string[];
  readonly sessions: readonly SessionFact[];
  readonly segments: readonly SegmentFact[];
  /** Published segments whose policy could not be established, by date (fail closed). */
  readonly authorizations: readonly AuthorizationFact[];
  readonly orgManagedSlots: ReadonlySet<string>;
  readonly occurrenceIntervals: ReadonlyMap<
    string,
    { readonly start: number; readonly end: number }
  >;
  readonly sessionRules: ReadonlyMap<
    string,
    { readonly classification: BreakClass | null; readonly rules: AttendancePolicyRules | null }
  >;
  readonly presence: readonly PresenceResponsibility[];
  /** Live confirmations by occurrence: CONFIRMED or FLAGGED. */
  readonly confirmations: ReadonlyMap<
    string,
    { readonly id: string; readonly status: 'CONFIRMED' | 'FLAGGED' }
  >;
  readonly storedAllocations: readonly StoredAllocation[];
  /** Phase 4.6C: current allocating decisions overlapping the owner dates' sessions. */
  readonly decisions: readonly DecisionFact[];
  /** Stored day states for center − 3 … center + 3 (absent: no row). */
  readonly storedDayStates: ReadonlyMap<string, string>;
  readonly assignments: ReadonlyMap<string, AssignmentFact>;
  readonly policyFacts: PolicyFacts;
  /** Existing assignment-day rows of the rebuilt dates, as `date|assignmentId`. */
  readonly existingAssignmentDays: ReadonlySet<string>;
  /** Owner dates with live scheduled confirmations (presence reconciliation needed). */
  readonly confirmationDates: ReadonlySet<string>;
  /** Owner dates with OPEN PRESENCE_NOT_CONFIRMED prompts (supersession check needed). */
  readonly openPromptDates: ReadonlySet<string>;
}

const ms = (d: Date) => d.getTime();

export function shiftDate(date: string, days: number): string {
  let d = date;
  for (let i = 0; i < Math.abs(days); i++) d = days > 0 ? nextDate(d) : previousDate(d);
  return d;
}

/**
 * Review F3: a watermark of the derivation inputs the Person lock does NOT serialize (published
 * duties and coverage, release requests, slots, overlap authorizations, the Person's assignments
 * and their context history, policy bindings and revisions). Read before the window is loaded and
 * again before it is written: under READ COMMITTED each statement sees the latest commits, so a
 * change committed in between would otherwise yield a result built from mixed inputs. A changed
 * watermark rolls the window back for a retry (nothing is acknowledged).
 */
export async function inputWatermark(tx: Tx, personId: string, center: string): Promise<string> {
  const from = shiftDate(center, -3);
  const to = shiftDate(center, 3);
  const rows = await tx.$queryRaw<{ w: string | null }[]>`
    WITH occ AS (
      -- Batch 4.5P (C2): the same set as the 4.5A form (four UNION branches), with each pair of
      -- branches merged into one: the Person's own occurrences, and the occurrences they cover,
      -- whose working date OR (review N2) published revision's date is in the range. The rows
      -- are consumed only as a set (IN), so the watermark is identical; it is cheaper to plan.
      SELECT o.id FROM shift_occurrences o
      WHERE o.person_id = ${personId}::uuid
        AND (o.local_date BETWEEN ${from}::date AND ${to}::date
             OR EXISTS (SELECT 1 FROM shift_occurrence_revisions r
                        WHERE r.occurrence_id = o.id AND r.revision = o.published_revision
                          AND r.local_date BETWEEN ${from}::date AND ${to}::date))
      UNION
      SELECT c.occurrence_id FROM coverage_assignments c
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      WHERE c.substitute_person_id = ${personId}::uuid
        AND (o.local_date BETWEEN ${from}::date AND ${to}::date
             OR EXISTS (SELECT 1 FROM shift_occurrence_revisions r
                        WHERE r.occurrence_id = o.id AND r.revision = o.published_revision
                          AND r.local_date BETWEEN ${from}::date AND ${to}::date))
    )
    SELECT md5(concat_ws('|',
      (SELECT string_agg(concat_ws(',', o.id, o.published_revision, o.published_live, o.version), ';' ORDER BY o.id)
         FROM shift_occurrences o WHERE o.id IN (SELECT id FROM occ)),
      (SELECT string_agg(concat_ws(',', c.id, c.published_revision, c.published_status, c.version), ';' ORDER BY c.id)
         FROM coverage_assignments c WHERE c.occurrence_id IN (SELECT id FROM occ)),
      (SELECT string_agg(concat_ws(',', q.id, q.published_revision, q.version), ';' ORDER BY q.id)
         FROM coverage_requirements q WHERE q.occurrence_id IN (SELECT id FROM occ)),
      -- Batch 4.5B-1 (M3, Owner option A): the slot's PUBLISHED revision only; a draft or a
      -- discarded draft changes neither this watermark nor the derivation.
      (SELECT string_agg(concat_ws(',', r.id, r.published_revision), ';' ORDER BY r.id)
         FROM responsibility_slots r WHERE r.id IN (SELECT o.slot_id FROM shift_occurrences o WHERE o.id IN (SELECT id FROM occ))),
      (SELECT string_agg(concat_ws(',', a.id, a.version), ';' ORDER BY a.id)
         FROM overlap_authorizations a WHERE a.person_id = ${personId}::uuid),
      (SELECT string_agg(concat_ws(',', a.id, a.version), ';' ORDER BY a.id)
         FROM assignments a WHERE a.person_id = ${personId}::uuid),
      (SELECT concat_ws(',', count(*), max(h.recorded_at), max(h.valid_to))
         FROM assignment_context_history h WHERE h.person_id = ${personId}::uuid),
      (SELECT concat_ws(',', count(*), max(b.created_at), sum(b.version), max(b.effective_to))
         FROM attendance_policy_bindings b),
      (SELECT concat_ws(',', count(*), max(v.created_at), max(v.effective_to))
         FROM attendance_policy_revisions v),
      (SELECT string_agg(timezone, ',') FROM organizations)
    )) AS w`;
  return rows[0]?.w ?? '';
}

/**
 * Reads that `loadWindow` may share between the windows of ONE transaction that reads a single
 * snapshot and writes nothing between those windows: the recalculation preview's dry run
 * (REPEATABLE READ; its only write, the proposed revision, comes before the first window). Only
 * reads that do not depend on the window's dates are shared: the organization row, per Person
 * their assignments and overlap authorizations, and the session-rule revisions by id. Created by
 * `windowReadCache`, which refuses a transaction below REPEATABLE READ (each READ COMMITTED
 * statement takes a new snapshot).
 */
export interface WindowReadCache {
  readonly reads: Map<string, Promise<unknown>>;
}

export async function windowReadCache(tx: Tx): Promise<WindowReadCache> {
  const level = (
    await tx.$queryRaw<{ level: string }[]>`
      SELECT current_setting('transaction_isolation') AS level`
  )[0]?.level;
  if (level !== 'repeatable read' && level !== 'serializable') {
    throw new Error(`windowReadCache needs one snapshot (REPEATABLE READ), not ${String(level)}`);
  }
  return { reads: new Map() };
}

function shared<T>(cache: WindowReadCache | undefined, key: string, read: () => Promise<T>) {
  if (!cache) return read();
  let p = cache.reads.get(key) as Promise<T> | undefined;
  if (!p) {
    p = read();
    cache.reads.set(key, p);
  }
  return p;
}

export async function loadWindow(
  tx: Tx,
  personId: string,
  center: string,
  /** Only the recalculation preview passes one (see `WindowReadCache`). */
  cache?: WindowReadCache,
): Promise<WindowInputs> {
  const owners = [shiftDate(center, -1), center, shiftDate(center, 1)];
  const aggregateDates = datesBetween(shiftDate(center, -2), shiftDate(center, 2));
  const outerFrom = shiftDate(center, -3);
  const outerTo = shiftDate(center, 3);

  // Batch 4.5P (C3): the organization row is read once and shared with `loadPolicyFacts` (the
  // same singleton row, read between the two watermark reads, which include its time zone).
  const org = await shared(
    cache,
    'organization',
    () =>
      tx.$queryRaw<
        { id: string; tz: string }[]
      >`SELECT id, timezone AS tz FROM organizations LIMIT 1`,
  );
  const timeZone = org[0]?.tz ?? 'America/Toronto';

  // Sessions of the seven owner dates (outer ones only for their allocations' context: open
  // sessions and breaks matter to late/early classification and assignment-day states).
  const sessionRows = await tx.$queryRaw<
    {
      id: string;
      local_date: Date;
      status: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
      start_at: Date;
      end_at: Date | null;
      horizon_at: Date;
      start_event_id: string;
      end_event_id: string | null;
      session_rules_revision_id: string;
      start_location: string | null;
      end_location: string | null;
      declared_assignment_id: string | null;
      breaks: { id: string; s: string; e: string | null }[];
    }[]
  >`
    SELECT s.id, s.local_date, s.status::text AS status, s.start_at, s.end_at, s.horizon_at, s.start_event_id,
           s.end_event_id, s.session_rules_revision_id,
           ds.work_location_id AS start_location, de.work_location_id AS end_location,
           es.declared_assignment_id,
           coalesce((SELECT json_agg(json_build_object(
                       'id', b.id,
                       's', to_char(b.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       'e', to_char(b.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                     ORDER BY b.start_at, b.id)
                     FROM session_breaks b WHERE b.session_id = s.id), '[]'::json) AS breaks
    FROM timed_sessions s
    JOIN attendance_events es ON es.id = s.start_event_id
    LEFT JOIN kiosk_devices ds ON ds.id = es.device_id
    LEFT JOIN attendance_events ee ON ee.id = s.end_event_id
    LEFT JOIN kiosk_devices de ON de.id = ee.device_id
    WHERE s.person_id = ${personId}::uuid AND s.status <> 'VOID'
      AND s.local_date BETWEEN ${outerFrom}::date AND ${outerTo}::date
    ORDER BY s.start_at, s.id`;
  const sessions: SessionFact[] = sessionRows.map((s) => ({
    id: s.id,
    ownerDate: fromDbDate(s.local_date),
    status: s.status,
    start: ms(s.start_at),
    end: s.end_at ? ms(s.end_at) : null,
    horizon: ms(s.horizon_at),
    startEventId: s.start_event_id,
    endEventId: s.end_event_id,
    rulesRevisionId: s.session_rules_revision_id,
    breaks: s.breaks.map((b) => ({
      id: b.id,
      start: Date.parse(b.s),
      end: b.e === null ? null : Date.parse(b.e),
    })),
    startLocationId: s.start_location,
    endLocationId: s.end_location,
    declaredAssignmentId: s.declared_assignment_id,
  }));

  // Every assignment of the Person (any status): segment policies, unscheduled-time candidates
  // (AMBIGUOUS_ALLOCATION) and the assignment inputs hashed per assignment-day (Q7).
  const assignmentRows = await shared(
    cache,
    `assignments:${personId}`,
    () => tx.$queryRaw<
      { id: string; start_date: Date; end_date: Date | null; status: string; volunteer: boolean }[]
    >`
    SELECT a.id, a.start_date, a.end_date, a.status::text AS status, (g.kind = 'VOLUNTEER') AS volunteer
    FROM assignments a JOIN engagements g ON g.id = a.engagement_id
    WHERE a.person_id = ${personId}::uuid ORDER BY a.id`,
  );
  const assignments = new Map(
    assignmentRows.map((a) => [
      a.id,
      {
        id: a.id,
        startDate: fromDbDate(a.start_date),
        endDate: a.end_date ? fromDbDate(a.end_date) : null,
        status: a.status,
        volunteer: a.volunteer,
      },
    ]),
  );
  const policyFacts = await loadPolicyFacts(tx, {
    assignmentIds: [...assignments.keys()],
    from: outerFrom,
    to: outerTo,
    organization: { id: org[0]?.id ?? null, tz: org[0]?.tz ?? null },
    ...(cache
      ? {
          assignmentRows: await shared(cache, `policyAssignments:${personId}`, () =>
            loadPolicyAssignmentRows(tx, [...assignments.keys()]),
          ),
        }
      : {}),
  });

  // Published segments (ORIGINAL minus published releases, published CONFIRMED coverage, never
  // UNCOVERED, EXPLORING never releases, drafts and cancellations absent) of every date the
  // window's sessions or assignment-days can reach.
  const published = await forPerson(tx, personId, outerFrom, outerTo, {
    overlaps: false,
    coverSought: false,
  });
  const derived = published.filter(
    (s) => s.role !== 'UNCOVERED' && s.personId === personId && s.assignmentId !== null,
  );
  const rawSegments: SegmentFact[] = derived.map((s) => {
    const role = s.role as 'ORIGINAL' | 'COVERAGE';
    const assignmentId = s.assignmentId as string;
    const startAt = new Date(s.startAt).toISOString();
    const endAt = new Date(s.endAt).toISOString();
    const releaseRequests =
      role === 'ORIGINAL'
        ? [...s.releaseRequests]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((r) => ({ id: r.id, revision: r.revision }))
        : [];
    const fingerprint = presenceFingerprint(personId, s.occurrenceId, {
      version: PRESENCE_FINGERPRINT_VERSION,
      role,
      assignmentId,
      occurrenceRevision: s.occurrenceRevision,
      workLocationId: s.workLocationId,
      segments: [
        {
          startAt,
          endAt,
          coverageAssignmentId: s.coverageAssignmentId,
          coverageRevision: s.coverageRevision,
        },
      ],
      releaseRequests,
    });
    const outcome = resolveFromFacts(policyFacts, assignmentId, s.localDate, new Date(s.startAt));
    const facts = policyFacts.assignments.get(assignmentId);
    // Q7: the assignment's historical context at the segment's start must be reliably recorded,
    // whatever policy level wins (an ASSIGNMENT binding does not consult it); never invented.
    const context = facts
      ? contextAt(facts.intervals, new Date(s.startAt))
      : { kind: 'UNKNOWN' as const };
    const resolution: SegmentResolution = !outcome.ok
      ? { ok: false, code: outcome.code }
      : context.kind === 'UNKNOWN'
        ? { ok: false, code: 'ASSIGNMENT_CONTEXT_UNRECORDED' }
        : outcome.resolution.mode === 'TIMED' && !outcome.resolution.rules.breaks
          ? // A TIMED policy without break rules cannot classify a break (Q5 spirit): fail closed.
            { ok: false, code: 'BREAK_CLASSIFICATION_MISSING' }
          : {
              ok: true,
              revisionId: outcome.resolution.revisionId,
              mode: outcome.resolution.mode,
              classification: outcome.resolution.rules.breaks?.classification ?? null,
              graceLateMinutes: outcome.resolution.rules.timed?.graceLateMinutes ?? null,
              graceEarlyMinutes: outcome.resolution.rules.timed?.graceEarlyDepartureMinutes ?? null,
            };
    return {
      key: `${role}:${s.occurrenceId}:${s.coverageAssignmentId ?? '-'}:${startAt}:${endAt}`,
      role,
      occurrenceId: s.occurrenceId,
      occurrenceRevision: s.occurrenceRevision,
      assignmentId,
      programId: s.programId,
      workLocationId: s.workLocationId,
      slotId: s.slotId,
      coverageAssignmentId: s.coverageAssignmentId,
      coverageRevision: s.coverageRevision,
      releaseRequests,
      localDate: s.localDate,
      start: Date.parse(s.startAt),
      end: Date.parse(s.endAt),
      fingerprint,
      resolution,
    };
  });

  const occurrenceIds = [...new Set(rawSegments.map((s) => s.occurrenceId))];
  const occurrenceRows =
    occurrenceIds.length === 0
      ? []
      : await tx.$queryRaw<{ id: string; s: Date; e: Date }[]>`
          SELECT id, published_start_at AS s, published_end_at AS e FROM shift_occurrences
          WHERE id = ANY(${occurrenceIds}::uuid[]) AND published_start_at IS NOT NULL`;
  const occurrenceIntervals = new Map(
    occurrenceRows.map((r) => [r.id, { start: ms(r.s), end: ms(r.e) }]),
  );
  const slotIds = [
    ...new Set(rawSegments.map((s) => s.slotId).filter((x): x is string => x !== null)),
  ];
  const slotRows =
    slotIds.length === 0
      ? []
      : // Batch 4.5B-1 (M3, Owner option A): the management of the slot's PUBLISHED revision
        // (published state only, like every other schedule input; P4-D14). A draft change, a
        // timetable save or a discarded draft never changes a derivation.
        await tx.$queryRaw<{ id: string; management: string | null }[]>`
          SELECT s.id,
                 CASE WHEN r.status <> 'CANCELLED' THEN r.management::text END AS management
          FROM responsibility_slots s
          LEFT JOIN responsibility_slot_revisions r
            ON r.slot_id = s.id AND r.revision = s.published_revision
          WHERE s.id = ANY(${slotIds}::uuid[])`;
  // PB9 (fail closed): a published duty whose slot has no valid published revision (none, or a
  // CANCELLED one; or the slot row is missing) has no known management, so neither program- nor
  // organization-managed authorization is assumed: its segments are unresolved and their days
  // UNDERIVABLE (SLOT_PUBLICATION_INCONSISTENT), never a fabricated result.
  const slotManagement = new Map(slotRows.map((r) => [r.id, r.management]));
  const segments: SegmentFact[] = rawSegments.map((s) =>
    s.slotId !== null && (slotManagement.get(s.slotId) ?? null) === null
      ? { ...s, resolution: { ok: false, code: 'SLOT_PUBLICATION_INCONSISTENT' } }
      : s,
  );

  // Overlap authorizations of ANY status: the as-of classification (Q2) uses their approval and
  // revocation instants, never the live status.
  const { authRows, authItems } = await shared(cache, `authorizations:${personId}`, async () => {
    const authRows = await tx.$queryRaw<
      {
        id: string;
        assignment_a_id: string;
        assignment_b_id: string;
        program_a_id: string;
        program_b_id: string;
        kind: 'STANDING' | 'TEMPORARY' | 'ONE_TIME';
        valid_from: Date | null;
        valid_to: Date | null;
        approver_scope: 'ORGANIZATION' | 'PROGRAM';
        approved_at: Date;
        revoked_at: Date | null;
      }[]
    >`
    SELECT id, assignment_a_id, assignment_b_id, program_a_id, program_b_id, kind::text AS kind,
           valid_from, valid_to, approver_scope::text AS approver_scope, approved_at, revoked_at
    FROM overlap_authorizations WHERE person_id = ${personId}::uuid ORDER BY id`;
    const authIds = authRows.map((a) => a.id);
    const authItems =
      authIds.length === 0
        ? []
        : await tx.$queryRaw<
            { authorization_id: string; kind: string; item_id: string; s: Date; e: Date }[]
          >`
          SELECT authorization_id, 'OCCURRENCE' AS kind, occurrence_id AS item_id,
                 approved_start_at AS s, approved_end_at AS e
          FROM overlap_authorization_occurrences WHERE authorization_id = ANY(${authIds}::uuid[])
          UNION ALL
          SELECT authorization_id, 'COVERAGE', coverage_id, approved_start_at, approved_end_at
          FROM overlap_authorization_coverages WHERE authorization_id = ANY(${authIds}::uuid[])`;
    return { authRows, authItems };
  });
  const authOcc = authItems.filter((x) => x.kind === 'OCCURRENCE');
  const authCov = authItems.filter((x) => x.kind === 'COVERAGE');
  const authorizations: AuthorizationFact[] = authRows.map((a) => ({
    id: a.id,
    assignmentA: a.assignment_a_id,
    assignmentB: a.assignment_b_id,
    programA: a.program_a_id,
    programB: a.program_b_id,
    kind: a.kind,
    validFrom: a.valid_from ? fromDbDate(a.valid_from) : null,
    validTo: a.valid_to ? fromDbDate(a.valid_to) : null,
    approverScope: a.approver_scope,
    approvedAt: ms(a.approved_at),
    revokedAt: a.revoked_at ? ms(a.revoked_at) : null,
    occurrences: new Map(
      authOcc
        .filter((x) => x.authorization_id === a.id)
        .map((x) => [x.item_id, { start: ms(x.s), end: ms(x.e) }]),
    ),
    coverages: new Map(
      authCov
        .filter((x) => x.authorization_id === a.id)
        .map((x) => [x.item_id, { start: ms(x.s), end: ms(x.e) }]),
    ),
  }));

  // P4-D29: whole-session rules (break classification of unallocated time, required breaks) come
  // from the ORGANIZATION revision recorded on the session.
  const ruleIds = [...new Set(sessions.map((s) => s.rulesRevisionId))];
  const ruleRows =
    ruleIds.length === 0
      ? []
      : await shared(
          cache,
          `sessionRules:${[...ruleIds].sort().join(',')}`,
          () => tx.$queryRaw<{ id: string; rules: AttendancePolicyRules }[]>`
          SELECT id, rules FROM attendance_policy_revisions WHERE id = ANY(${ruleIds}::uuid[])`,
        );
  const sessionRules = new Map(
    ruleRows.map((r) => [
      r.id,
      { classification: r.rules?.breaks?.classification ?? null, rules: r.rules ?? null },
    ]),
  );

  const presence = await presenceResponsibilities(
    tx,
    personId,
    aggregateDates[0]!,
    aggregateDates[aggregateDates.length - 1]!,
    { segments: published, facts: policyFacts },
  );
  const confirmationRows =
    presence.length === 0
      ? []
      : await tx.$queryRaw<
          { id: string; occurrence_id: string; status: 'CONFIRMED' | 'FLAGGED' }[]
        >`
          SELECT id, occurrence_id, status::text AS status FROM presence_confirmations
          WHERE person_id = ${personId}::uuid
            AND occurrence_id = ANY(${presence.map((p) => p.occurrenceId)}::uuid[])
            AND status IN ('CONFIRMED', 'FLAGGED')`;
  const confirmations = new Map(
    confirmationRows.map((c) => [c.occurrence_id, { id: c.id, status: c.status }]),
  );

  // Allocations of the outer owners (not re-derived here) that count for the rebuilt dates.
  const outerOwners = [outerFrom, shiftDate(center, -2), shiftDate(center, 2), outerTo];
  const storedRows = await tx.$queryRaw<
    {
      owner_date: Date;
      local_date: Date;
      session_id: string;
      role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED' | 'DECIDED';
      assignment_id: string | null;
      allocation_decision_id: string | null;
      occurrence_id: string | null;
      coverage_assignment_id: string | null;
      segment_start_at: Date | null;
      segment_end_at: Date | null;
      segment_fingerprint: Uint8Array | null;
      policy_revision_id: string | null;
      start_at: Date;
      end_at: Date;
      net_ms: bigint;
      paid_break_ms: bigint;
      unpaid_break_ms: bigint;
      overlap_status: 'NONE' | 'AUTHORIZED' | 'UNAUTHORIZED';
      overlap_authorization_ids: string[];
    }[]
  >`
    SELECT owner_date, local_date, session_id, role::text AS role, assignment_id,
           allocation_decision_id, occurrence_id,
           coverage_assignment_id, segment_start_at, segment_end_at, segment_fingerprint,
           policy_revision_id, start_at, end_at, net_ms, paid_break_ms, unpaid_break_ms,
           overlap_status::text AS overlap_status, overlap_authorization_ids
    FROM attendance_allocations
    WHERE person_id = ${personId}::uuid AND owner_date = ANY(${outerOwners}::date[])
      AND local_date BETWEEN ${aggregateDates[0]!}::date AND ${aggregateDates[aggregateDates.length - 1]!}::date`;
  const storedAllocations: StoredAllocation[] = storedRows.map((r) => ({
    ownerDate: fromDbDate(r.owner_date),
    localDate: fromDbDate(r.local_date),
    sessionId: r.session_id,
    role: r.role,
    assignmentId: r.assignment_id,
    allocationDecisionId: r.allocation_decision_id,
    occurrenceId: r.occurrence_id,
    coverageAssignmentId: r.coverage_assignment_id,
    segmentStart: r.segment_start_at ? ms(r.segment_start_at) : null,
    segmentEnd: r.segment_end_at ? ms(r.segment_end_at) : null,
    segmentFingerprint: r.segment_fingerprint ? Buffer.from(r.segment_fingerprint) : null,
    policyRevisionId: r.policy_revision_id,
    start: ms(r.start_at),
    end: ms(r.end_at),
    netMs: Number(r.net_ms),
    paidBreakMs: Number(r.paid_break_ms),
    unpaidBreakMs: Number(r.unpaid_break_ms),
    overlapStatus: r.overlap_status,
    overlapAuthorizationIds: [...r.overlap_authorization_ids].sort(),
  }));
  // Phase 4.6C: the current allocating decisions overlapping the owner dates' sessions (the
  // derivation applies them to whatever unscheduled time they still overlap, whichever session
  // now holds it: a replacement keeps a still-applicable decision, B-17).
  const ownerSessions = sessions.filter((s) => owners.includes(s.ownerDate));
  const decisions: DecisionFact[] =
    ownerSessions.length === 0
      ? []
      : (
          await tx.$queryRaw<
            {
              id: string;
              assignment_id: string;
              session_id: string;
              owner_date: Date;
              start_at: Date;
              end_at: Date;
            }[]
          >`
            SELECT d.id, d.assignment_id, d.session_id, d.owner_date, d.start_at, d.end_at
            FROM attendance_allocation_decisions d
            WHERE d.person_id = ${personId}::uuid AND d.assignment_id IS NOT NULL
              AND d.start_at < ${new Date(Math.max(...ownerSessions.map((s) => s.end ?? s.horizon)))}::timestamptz
              AND d.end_at > ${new Date(Math.min(...ownerSessions.map((s) => s.start)))}::timestamptz
              AND NOT EXISTS (SELECT 1 FROM attendance_allocation_decisions n
                              WHERE n.supersedes_decision_id = d.id)
            ORDER BY d.start_at, d.id`
        ).map((d) => ({
          id: d.id,
          assignmentId: d.assignment_id,
          sessionId: d.session_id,
          ownerDate: fromDbDate(d.owner_date),
          start: ms(d.start_at),
          end: ms(d.end_at),
        }));
  // Stored day states, existing assignment-days and the presence work the owners need, in one
  // statement.
  const facts2 = await tx.$queryRaw<{ kind: string; local_date: Date; value: string | null }[]>`
    SELECT 'DAY' AS kind, local_date, derivation_state::text AS value FROM attendance_days
    WHERE person_id = ${personId}::uuid AND local_date BETWEEN ${outerFrom}::date AND ${outerTo}::date
    UNION ALL
    SELECT 'ASSIGNMENT_DAY', local_date, assignment_id::text FROM attendance_day_assignments
    WHERE person_id = ${personId}::uuid
      AND local_date BETWEEN ${aggregateDates[0]!}::date AND ${aggregateDates[aggregateDates.length - 1]!}::date
    UNION ALL
    SELECT DISTINCT 'CONFIRMATION', occurrence_local_date, NULL FROM presence_confirmations
    WHERE person_id = ${personId}::uuid AND occurrence_local_date = ANY(${owners}::date[])
      AND occurrence_id IS NOT NULL AND status IN ('CONFIRMED', 'FLAGGED')
    UNION ALL
    SELECT DISTINCT 'PROMPT', local_date, NULL FROM attendance_exceptions
    WHERE person_id = ${personId}::uuid AND local_date = ANY(${owners}::date[])
      AND type = 'PRESENCE_NOT_CONFIRMED' AND status = 'OPEN'`;
  const of = (kind: string) => facts2.filter((r) => r.kind === kind);
  const storedDayStates = new Map(of('DAY').map((r) => [fromDbDate(r.local_date), r.value!]));
  const existingAssignmentDays = new Set(
    of('ASSIGNMENT_DAY').map((r) => `${fromDbDate(r.local_date)}|${r.value}`),
  );
  const confirmationDates = new Set(of('CONFIRMATION').map((r) => fromDbDate(r.local_date)));
  const openPromptDates = new Set(of('PROMPT').map((r) => fromDbDate(r.local_date)));

  return {
    personId,
    timeZone,
    center,
    owners,
    aggregateDates,
    sessions,
    segments,
    authorizations,
    orgManagedSlots: new Set(
      slotRows.filter((r) => r.management === 'ORGANIZATION').map((r) => r.id),
    ),
    occurrenceIntervals,
    sessionRules,
    presence,
    confirmations,
    storedAllocations,
    decisions,
    storedDayStates,
    assignments,
    policyFacts,
    existingAssignmentDays,
    confirmationDates,
    openPromptDates,
  };
}
