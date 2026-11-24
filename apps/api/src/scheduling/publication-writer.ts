import { getRequestContext } from '../common/context/request-context.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  type DeliverableNotice,
  NOTIFICATION_CHANNELS,
} from '../notifications/notification-channel.js';
import {
  planNotices,
  type UndeliverableReason,
  undeliverableOf,
} from '../notifications/notices.js';
import { assessCoverageItems, coverageSnapshot } from './coverage-substitute.js';
import { enforcementActive, evaluateDuties, snapshotOf } from './eligibility.js';
import { uuid7 } from './uuid7.js';
import {
  publishedFacts,
  requestPublicationRederivation,
  touchedOccurrences,
} from '../attendance/schedule-evidence.js';

type Tx = Prisma.TransactionClient;

export type PublicationKind = 'MANUAL' | 'IMPACT_RESOLUTION' | 'DISCARD';
export type PublicationChange = 'ADDED' | 'CHANGED' | 'CANCELLED';

export interface PublicationWrite {
  readonly kind: PublicationKind;
  readonly programId: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly narrowed?: boolean;
  readonly excludedSelfInvolved?: boolean;
  readonly warningsAcknowledged?: readonly string[];
  /** Batch 3.4A (security review M1): the reason for eligibility acknowledgements (redacted). */
  readonly eligibilityAcknowledgementReason?: string | null;
  /** Duties and slots to publish; the caller has locked them `FOR UPDATE`. */
  readonly occurrenceIds: readonly string[];
  readonly slotIds: readonly string[];
  /**
   * Batch 3.4B: pending coverage requests and coverage to publish (locked `FOR UPDATE` by the
   * caller). DRAFT coverage becomes CONFIRMED with an immutable eligibility snapshot (S28).
   */
  readonly requirementIds?: readonly string[];
  readonly coverageIds?: readonly string[];
  readonly actorUserId: string;
}

export interface PublishedItem {
  readonly subjectType: 'OCCURRENCE' | 'SLOT' | 'COVERAGE_REQUIREMENT' | 'COVERAGE';
  readonly subjectId: string;
  readonly revision: number;
  readonly change: PublicationChange;
  readonly programId: string;
}

export interface WrittenPublication {
  readonly id: string;
  readonly publishedAt: Date;
  readonly eligibilityEnforcement: 'ACTIVE' | 'NOT_ACTIVE';
  readonly items: PublishedItem[];
  /** Batch 3.5: the notices written with this publication (none for a discard, P35-4). */
  readonly notices: DeliverableNotice[];
  /** Batch 3.5 (R5.2): recipients without a usable account, and why. */
  readonly undeliverable: ReadonlyMap<string, UndeliverableReason>;
  /** Batch 4.5B-1 (Q9): distinct attendance Person-days requested for recomputation. */
  readonly attendanceDaysRequested: number;
}

/**
 * Batch 3.2: writes one publication, set-based (S7, S8, S10).
 *
 * For every subject: a never-published `DRAFT` becomes `PUBLISHED` with a new revision (reason
 * `PUBLISHED`, snapshot copied from the row, so it equals the working copy); then the published
 * pointer (and, for duties, the published interval and liveness) is set to the working
 * revision. A `CANCELLED` working copy publishes the cancellation (`published_live` false).
 * The publication row and one item per subject are written in the same transaction; the
 * database refuses at commit any published revision without the item that set it
 * (`schedule_publication`), and I2 (published overlap) is a deferred exclusion constraint.
 *
 * The caller decides WHAT may be published (authorization, units, blocking problems) and holds
 * the locks; this function only records it. An empty set writes an empty publication.
 *
 * Batch 3.4A (S28, S35, R11.4): every publication records the eligibility enforcement state,
 * and every live published duty its holder's eligibility snapshot (requirements evaluated,
 * classification, state, qualification and verification ids, warnings acknowledged), whatever
 * the publication kind. Snapshots are append-only with the items.
 */
export async function writePublication(tx: Tx, w: PublicationWrite): Promise<WrittenPublication> {
  const correlationId = getRequestContext()?.correlationId ?? null;
  const actor = w.actorUserId;
  const slotIds = [...w.slotIds];
  const occurrenceIds = [...w.occurrenceIds];
  const items: PublishedItem[] = [];
  // Batch 4.5B-1: the material published facts of everything this publication touches, before
  // it writes (the generalized attendance hook below compares them with the facts after).
  const touched = await touchedOccurrences(tx, {
    occurrenceIds,
    requirementIds: w.requirementIds ?? [],
    coverageIds: w.coverageIds ?? [],
    slotIds,
  });
  const before = await publishedFacts(tx, touched);

  if (slotIds.length > 0) {
    const rows = await tx.$queryRaw<
      { id: string; program_id: string; revision: number; change: PublicationChange }[]
    >`
      WITH old AS (
        SELECT id, status AS old_status, published_revision AS old_published
        FROM responsibility_slots WHERE id = ANY(${slotIds}::uuid[])
      ), u AS (
        UPDATE responsibility_slots s SET
          status = (CASE WHEN old.old_status = 'DRAFT' THEN 'PUBLISHED' ELSE s.status::text END)::occurrence_status,
          revision = s.revision + (old.old_status = 'DRAFT')::int,
          published_revision = s.revision + (old.old_status = 'DRAFT')::int,
          version = s.version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        FROM old WHERE s.id = old.id
        RETURNING s.*, old.old_status, old.old_published
      ), snap AS (
        INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
          congregation_key, local_date, local_start_time, local_end_time, end_day_offset,
          start_at, end_at, dst_flags, work_location_id, holder_mode, management, status,
          change_reason, actor_user_id, correlation_id)
        SELECT u.id, u.revision, u.program_id, u.series_key, u.congregation_key, u.local_date,
               u.local_start_time, u.local_end_time, u.end_day_offset, u.start_at, u.end_at,
               u.dst_flags, u.work_location_id, u.holder_mode, u.management, u.status,
               'PUBLISHED', ${actor}::uuid, ${correlationId}
        FROM u WHERE u.old_status = 'DRAFT'
      )
      SELECT id, program_id, published_revision AS revision,
             (CASE WHEN old_published IS NULL THEN 'ADDED'
                   WHEN status = 'CANCELLED' THEN 'CANCELLED' ELSE 'CHANGED' END) AS change
      FROM u ORDER BY id`;
    for (const r of rows) {
      items.push({
        subjectType: 'SLOT',
        subjectId: r.id,
        revision: r.revision,
        change: r.change,
        programId: r.program_id,
      });
    }
  }

  if (occurrenceIds.length > 0) {
    const rows = await tx.$queryRaw<
      { id: string; program_id: string; revision: number; change: PublicationChange }[]
    >`
      WITH old AS (
        SELECT id, status AS old_status, published_revision AS old_published
        FROM shift_occurrences WHERE id = ANY(${occurrenceIds}::uuid[])
      ), u AS (
        UPDATE shift_occurrences o SET
          status = (CASE WHEN old.old_status = 'DRAFT' THEN 'PUBLISHED' ELSE o.status::text END)::occurrence_status,
          revision = o.revision + (old.old_status = 'DRAFT')::int,
          published_revision = o.revision + (old.old_status = 'DRAFT')::int,
          published_start_at = o.start_at, published_end_at = o.end_at,
          published_live = (o.status <> 'CANCELLED'),
          version = o.version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        FROM old WHERE o.id = old.id
        RETURNING o.*, old.old_status, old.old_published
      ), snap AS (
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
          person_id, program_id, position_id, work_location_id, template_id, slot_id,
          succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, label, detached, status, self_prepared,
          change_reason, actor_user_id, correlation_id)
        SELECT u.id, u.revision, u.assignment_id, u.person_id, u.program_id, u.position_id,
               u.work_location_id, u.template_id, u.slot_id, u.succeeds_occurrence_id, u.origin,
               u.local_date, u.local_start_time, u.local_end_time, u.end_day_offset, u.start_at,
               u.end_at, u.dst_flags, u.label, u.detached, u.status, u.self_prepared,
               'PUBLISHED', ${actor}::uuid, ${correlationId}
        FROM u WHERE u.old_status = 'DRAFT'
      )
      SELECT id, program_id, published_revision AS revision,
             (CASE WHEN old_published IS NULL THEN 'ADDED'
                   WHEN status = 'CANCELLED' THEN 'CANCELLED' ELSE 'CHANGED' END) AS change
      FROM u ORDER BY id`;
    for (const r of rows) {
      items.push({
        subjectType: 'OCCURRENCE',
        subjectId: r.id,
        revision: r.revision,
        change: r.change,
        programId: r.program_id,
      });
    }
  }

  const active = await enforcementActive(tx);
  const coverageSnapshots = new Map<string, string>();
  const requirementIds = [...(w.requirementIds ?? [])].sort();
  const coverageIds = [...(w.coverageIds ?? [])].sort();
  if (requirementIds.length > 0) {
    // Batch 3.4B (R12): the published release state, interval and pointer follow the working
    // revision (a request's revision already holds its state).
    const rows = await tx.$queryRaw<
      { id: string; program_id: string; revision: number; change: PublicationChange }[]
    >`
      WITH old AS (
        SELECT id, published_revision AS old_published FROM coverage_requirements
        WHERE id = ANY(${requirementIds}::uuid[])
      ), u AS (
        UPDATE coverage_requirements q SET published_revision = q.revision,
          published_release_state = q.release_state, published_start_at = q.start_at,
          published_end_at = q.end_at, version = q.version + 1,
          updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        FROM old WHERE q.id = old.id
        RETURNING q.*, old.old_published
      )
      SELECT id, program_id, published_revision AS revision,
             (CASE WHEN old_published IS NULL THEN 'ADDED'
                   WHEN release_state <> 'RELEASED' THEN 'CANCELLED' ELSE 'CHANGED' END) AS change
      FROM u ORDER BY id`;
    for (const r of rows) {
      items.push({
        subjectType: 'COVERAGE_REQUIREMENT',
        subjectId: r.id,
        revision: r.revision,
        change: r.change,
        programId: r.program_id,
      });
    }
  }
  if (coverageIds.length > 0) {
    const drafts = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM coverage_assignments
      WHERE id = ANY(${coverageIds}::uuid[]) AND status = 'DRAFT' ORDER BY id`;
    for (const a of await assessCoverageItems(
      tx,
      drafts.map((d) => d.id),
      active,
    )) {
      coverageSnapshots.set(
        a.coverageId,
        JSON.stringify(
          coverageSnapshot(
            a.assessment,
            { assignmentId: a.substituteAssignmentId, personId: a.substitutePersonId },
            active,
            w.warningsAcknowledged ?? [],
            w.eligibilityAcknowledgementReason ?? null,
            a.evaluatedOn,
          ),
        ),
      );
    }
    const draftIds = drafts.map((d) => d.id);
    const rows = await tx.$queryRaw<
      { id: string; program_id: string; revision: number; change: PublicationChange }[]
    >`
      WITH old AS (
        SELECT c.id, c.status AS old_status, c.published_revision AS old_published, x.snap
        FROM coverage_assignments c
        LEFT JOIN unnest(${draftIds}::uuid[], ${draftIds.map((id) => coverageSnapshots.get(id) ?? null)}::text[])
          AS x(id, snap) ON x.id = c.id
        WHERE c.id = ANY(${coverageIds}::uuid[])
      ), u AS (
        UPDATE coverage_assignments c SET
          status = (CASE WHEN old.old_status = 'DRAFT' THEN 'CONFIRMED' ELSE c.status::text END)::coverage_assignment_status,
          revision = c.revision + (old.old_status = 'DRAFT')::int,
          published_revision = c.revision + (old.old_status = 'DRAFT')::int,
          published_status = (CASE WHEN old.old_status = 'DRAFT' THEN 'CONFIRMED' ELSE c.status::text END)::coverage_assignment_status,
          eligibility_snapshot = (CASE WHEN old.old_status = 'DRAFT' THEN old.snap::jsonb ELSE c.eligibility_snapshot END),
          version = c.version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        FROM old WHERE c.id = old.id
        RETURNING c.*, old.old_status, old.old_published
      ), snap AS (
        INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
          substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
          status, self_prepared, released_reason_category, change_reason, actor_user_id,
          correlation_id)
        SELECT u.id, u.revision, u.requirement_id, u.substitute_assignment_id,
               u.substitute_person_id, u.start_at, u.end_at, u.pay_arrangement, u.status,
               u.self_prepared, u.released_reason_category, 'PUBLISHED', ${actor}::uuid,
               ${correlationId}
        FROM u WHERE u.old_status = 'DRAFT'
      )
      SELECT id, program_id, published_revision AS revision,
             (CASE WHEN old_published IS NULL THEN 'ADDED'
                   WHEN status <> 'CONFIRMED' THEN 'CANCELLED' ELSE 'CHANGED' END) AS change
      FROM u ORDER BY id`;
    for (const r of rows) {
      items.push({
        subjectType: 'COVERAGE',
        subjectId: r.id,
        revision: r.revision,
        change: r.change,
        programId: r.program_id,
      });
    }
  }
  const live = items
    .filter((i) => i.subjectType === 'OCCURRENCE' && i.change !== 'CANCELLED')
    .map((i) => i.subjectId);
  const snapshots = new Map(
    (await evaluateDuties(tx, live)).map((d) => [
      d.occurrenceId,
      JSON.stringify(
        snapshotOf(
          d,
          active,
          w.warningsAcknowledged ?? [],
          w.eligibilityAcknowledgementReason ?? null,
        ),
      ),
    ]),
  );
  // Batch 3.5 (S21, S38, P35-1): the notices follow from the items just written, in this
  // transaction (a rollback removes them too). A discard restores the published values, so
  // employees see no change and nobody is notified (P35-4).
  const planned =
    w.kind === 'DISCARD'
      ? []
      : await planNotices(
          tx,
          items.map((i) => ({
            subjectType: i.subjectType,
            subjectId: i.subjectId,
            change: i.change,
          })),
        );
  const undeliverable = await undeliverableOf(
    tx,
    planned.map((n) => n.recipientPersonId),
  );
  const notices: DeliverableNotice[] = planned.map((n) => ({
    ...n,
    deliverable: !undeliverable.has(n.recipientPersonId),
  }));
  const id = uuid7();
  const published = await tx.$queryRaw<{ published_at: Date }[]>`
    INSERT INTO schedule_publications (id, kind, program_id, range_start, range_end, narrowed,
      excluded_self_involved, warnings_acknowledged, item_count, published_by_id, correlation_id,
      eligibility_enforcement, undeliverable_count)
    VALUES (${id}::uuid, ${w.kind}::schedule_publication_kind, ${w.programId}::uuid,
            ${w.from}::date, ${w.to}::date, ${w.narrowed ?? false},
            ${w.excludedSelfInvolved ?? false}, ${[...(w.warningsAcknowledged ?? [])]}::text[],
            ${items.length}, ${actor}::uuid, ${correlationId},
            ${active ? 'ACTIVE' : 'NOT_ACTIVE'}::eligibility_enforcement_state,
            ${undeliverable.size})
    RETURNING published_at`;
  if (items.length > 0) {
    await tx.$executeRaw`
      INSERT INTO schedule_publication_items (publication_id, subject_type, subject_id,
        subject_revision, program_id, change, eligibility_snapshot)
      SELECT ${id}::uuid, t::schedule_publication_subject, s, r, p,
             c::schedule_publication_change, e::jsonb
      FROM unnest(${items.map((i) => i.subjectType)}::text[],
                  ${items.map((i) => i.subjectId)}::uuid[],
                  ${items.map((i) => i.revision)}::int[],
                  ${items.map((i) => i.programId)}::uuid[],
                  ${items.map((i) => i.change)}::text[],
                  ${items.map((i) =>
                    i.subjectType === 'OCCURRENCE'
                      ? (snapshots.get(i.subjectId) ?? null)
                      : i.subjectType === 'COVERAGE'
                        ? (coverageSnapshots.get(i.subjectId) ?? null)
                        : null,
                  )}::text[])
        AS x(t, s, r, p, c, e)`;
  }
  // After the items: the database checks that each notice's subject was published here.
  for (const channel of NOTIFICATION_CHANNELS) await channel.deliver(tx, id, notices);
  const publishedAt = published[0]?.published_at ?? new Date();
  // Batch 4.4 (4.4-Q1) and 4.5B-1 (P4-D20 B, Q8): durable recompute requests, written in this
  // transaction; the derivation runs after commit (never here). Person-days with live presence
  // confirmations of anything published (not for a discard: it restores the published values,
  // P35-4), and the evidence-or-projection-bearing Person-days of every occurrence whose
  // material published facts changed. A discard, or a cosmetic republication, changes none.
  const attendanceDaysRequested = await requestPublicationRederivation(tx, {
    before,
    after: await publishedFacts(tx, touched),
    touched,
    presence: w.kind !== 'DISCARD',
    publicationId: id,
    at: publishedAt,
  });
  return {
    id,
    publishedAt,
    eligibilityEnforcement: active ? 'ACTIVE' : 'NOT_ACTIVE',
    items,
    notices,
    undeliverable,
    attendanceDaysRequested,
  };
}
