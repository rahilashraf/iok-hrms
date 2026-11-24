import type { AttendancePolicyRules } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  type PolicyFacts,
  datesBetween,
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
  readonly role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED';
  readonly assignmentId: string | null;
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
  readonly occurrenceIntervals: ReadonlyMap<string, { readonly start: number; readonly end: number }>;
  readonly sessionRules: ReadonlyMap<
    string,
    { readonly classification: BreakClass | null; readonly rules: AttendancePolicyRules | null }
  >;
  readonly presence: readonly PresenceResponsibility[];
  /** Live confirmations by occurrence: CONFIRMED or FLAGGED. */
  readonly confirmations: ReadonlyMap<string, { readonly id: string; readonly status: 'CONFIRMED' | 'FLAGGED' }>;
  readonly storedAllocations: readonly StoredAllocation[];
  /** Stored day states for center − 3 … center + 3 (absent: no row). */
  readonly storedDayStates: ReadonlyMap<string, string>;
  readonly assignments: ReadonlyMap<string, AssignmentFact>;
  readonly policyFacts: PolicyFacts;
}

const ms = (d: Date) => d.getTime();

export function shiftDate(date: string, days: number): string {
  let d = date;
  for (let i = 0; i < Math.abs(days); i++) d = days > 0 ? nextDate(d) : previousDate(d);
  return d;
}

export async function loadWindow(tx: Tx, personId: string, center: string): Promise<WindowInputs> {
  const owners = [shiftDate(center, -1), center, shiftDate(center, 1)];
  const aggregateDates = datesBetween(shiftDate(center, -2), shiftDate(center, 2));
  const outerFrom = shiftDate(center, -3);
  const outerTo = shiftDate(center, 3);

  const org = await tx.$queryRaw<{ tz: string }[]>`SELECT timezone AS tz FROM organizations LIMIT 1`;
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
      start_event_id: string;
      end_event_id: string | null;
      session_rules_revision_id: string;
      start_location: string | null;
      end_location: string | null;
      declared_assignment_id: string | null;
    }[]
  >`
    SELECT s.id, s.local_date, s.status::text AS status, s.start_at, s.end_at, s.start_event_id,
           s.end_event_id, s.session_rules_revision_id,
           ds.work_location_id AS start_location, de.work_location_id AS end_location,
           es.declared_assignment_id
    FROM timed_sessions s
    JOIN attendance_events es ON es.id = s.start_event_id
    LEFT JOIN kiosk_devices ds ON ds.id = es.device_id
    LEFT JOIN attendance_events ee ON ee.id = s.end_event_id
    LEFT JOIN kiosk_devices de ON de.id = ee.device_id
    WHERE s.person_id = ${personId}::uuid AND s.status <> 'VOID'
      AND s.local_date BETWEEN ${outerFrom}::date AND ${outerTo}::date
    ORDER BY s.start_at, s.id`;
  const breakRows =
    sessionRows.length === 0
      ? []
      : await tx.$queryRaw<{ id: string; session_id: string; start_at: Date; end_at: Date | null }[]>`
          SELECT id, session_id, start_at, end_at FROM session_breaks
          WHERE session_id = ANY(${sessionRows.map((s) => s.id)}::uuid[])
          ORDER BY start_at, id`;
  const sessions: SessionFact[] = sessionRows.map((s) => ({
    id: s.id,
    ownerDate: fromDbDate(s.local_date),
    status: s.status,
    start: ms(s.start_at),
    end: s.end_at ? ms(s.end_at) : null,
    startEventId: s.start_event_id,
    endEventId: s.end_event_id,
    rulesRevisionId: s.session_rules_revision_id,
    breaks: breakRows
      .filter((b) => b.session_id === s.id)
      .map((b) => ({ id: b.id, start: ms(b.start_at), end: b.end_at ? ms(b.end_at) : null })),
    startLocationId: s.start_location,
    endLocationId: s.end_location,
    declaredAssignmentId: s.declared_assignment_id,
  }));

  // Every assignment of the Person (any status): segment policies, unscheduled-time candidates
  // (AMBIGUOUS_ALLOCATION) and the assignment inputs hashed per assignment-day (Q7).
  const assignmentRows = await tx.$queryRaw<
    { id: string; start_date: Date; end_date: Date | null; status: string }[]
  >`
    SELECT id, start_date, end_date, status::text AS status FROM assignments
    WHERE person_id = ${personId}::uuid ORDER BY id`;
  const assignments = new Map(
    assignmentRows.map((a) => [
      a.id,
      {
        id: a.id,
        startDate: fromDbDate(a.start_date),
        endDate: a.end_date ? fromDbDate(a.end_date) : null,
        status: a.status,
      },
    ]),
  );
  const policyFacts = await loadPolicyFacts(tx, {
    assignmentIds: [...assignments.keys()],
    from: outerFrom,
    to: outerTo,
  });

  // Published segments (ORIGINAL minus published releases, published CONFIRMED coverage, never
  // UNCOVERED, EXPLORING never releases, drafts and cancellations absent) of every date the
  // window's sessions or assignment-days can reach.
  const derived = (await forPerson(tx, personId, outerFrom, outerTo)).filter(
    (s) => s.role !== 'UNCOVERED' && s.personId === personId && s.assignmentId !== null,
  );
  const segments: SegmentFact[] = derived.map((s) => {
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
    const resolution: SegmentResolution = outcome.ok
      ? {
          ok: true,
          revisionId: outcome.resolution.revisionId,
          mode: outcome.resolution.mode,
          classification: outcome.resolution.rules.breaks?.classification ?? null,
          graceLateMinutes: outcome.resolution.rules.timed?.graceLateMinutes ?? null,
          graceEarlyMinutes: outcome.resolution.rules.timed?.graceEarlyDepartureMinutes ?? null,
        }
      : { ok: false, code: outcome.code };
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

  const occurrenceIds = [...new Set(segments.map((s) => s.occurrenceId))];
  const occurrenceRows =
    occurrenceIds.length === 0
      ? []
      : await tx.$queryRaw<{ id: string; s: Date; e: Date }[]>`
          SELECT id, published_start_at AS s, published_end_at AS e FROM shift_occurrences
          WHERE id = ANY(${occurrenceIds}::uuid[]) AND published_start_at IS NOT NULL`;
  const occurrenceIntervals = new Map(
    occurrenceRows.map((r) => [r.id, { start: ms(r.s), end: ms(r.e) }]),
  );
  const slotIds = [...new Set(segments.map((s) => s.slotId).filter((x): x is string => x !== null))];
  const slotRows =
    slotIds.length === 0
      ? []
      : await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM responsibility_slots
          WHERE id = ANY(${slotIds}::uuid[]) AND management = 'ORGANIZATION'`;

  // Overlap authorizations of ANY status: the as-of classification (Q2) uses their approval and
  // revocation instants, never the live status.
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
  const authOcc =
    authIds.length === 0
      ? []
      : await tx.$queryRaw<{ authorization_id: string; occurrence_id: string; s: Date; e: Date }[]>`
          SELECT authorization_id, occurrence_id, approved_start_at AS s, approved_end_at AS e
          FROM overlap_authorization_occurrences WHERE authorization_id = ANY(${authIds}::uuid[])`;
  const authCov =
    authIds.length === 0
      ? []
      : await tx.$queryRaw<{ authorization_id: string; coverage_id: string; s: Date; e: Date }[]>`
          SELECT authorization_id, coverage_id, approved_start_at AS s, approved_end_at AS e
          FROM overlap_authorization_coverages WHERE authorization_id = ANY(${authIds}::uuid[])`;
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
        .map((x) => [x.occurrence_id, { start: ms(x.s), end: ms(x.e) }]),
    ),
    coverages: new Map(
      authCov
        .filter((x) => x.authorization_id === a.id)
        .map((x) => [x.coverage_id, { start: ms(x.s), end: ms(x.e) }]),
    ),
  }));

  // P4-D29: whole-session rules (break classification of unallocated time, required breaks) come
  // from the ORGANIZATION revision recorded on the session.
  const ruleIds = [...new Set(sessions.map((s) => s.rulesRevisionId))];
  const ruleRows =
    ruleIds.length === 0
      ? []
      : await tx.$queryRaw<{ id: string; rules: AttendancePolicyRules }[]>`
          SELECT id, rules FROM attendance_policy_revisions WHERE id = ANY(${ruleIds}::uuid[])`;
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
  );
  const confirmationRows =
    presence.length === 0
      ? []
      : await tx.$queryRaw<{ id: string; occurrence_id: string; status: 'CONFIRMED' | 'FLAGGED' }[]>`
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
      role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED';
      assignment_id: string | null;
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
    SELECT owner_date, local_date, session_id, role::text AS role, assignment_id, occurrence_id,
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
  const dayRows = await tx.$queryRaw<{ local_date: Date; state: string }[]>`
    SELECT local_date, derivation_state::text AS state FROM attendance_days
    WHERE person_id = ${personId}::uuid AND local_date BETWEEN ${outerFrom}::date AND ${outerTo}::date`;
  const storedDayStates = new Map(dayRows.map((r) => [fromDbDate(r.local_date), r.state]));

  return {
    personId,
    timeZone,
    center,
    owners,
    aggregateDates,
    sessions,
    segments,
    authorizations,
    orgManagedSlots: new Set(slotRows.map((r) => r.id)),
    occurrenceIntervals,
    sessionRules,
    presence,
    confirmations,
    storedAllocations,
    storedDayStates,
    assignments,
    policyFacts,
  };
}
