import { Prisma } from '../generated/prisma/client.js';
import { slotManagementSql, type SlotManagementView } from './slot-management.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.3: overlap detection between DIFFERENT assignments of one Person (I7; ARCHITECTURE
 * §7.1; S9). Same-assignment overlaps are impossible (I1, I2: database exclusion constraints).
 *
 * - **Intervals are half-open** `[start, end)`: adjacent duties (one ends when the next starts)
 *   do not overlap. Instants are `timestamptz`, so overnight duties and DST transitions compare
 *   correctly without any local-time arithmetic.
 * - **States.** `WORKING` compares live working copies (drafts and pending changes);
 *   `PUBLISHED` compares published live intervals; `POST_PUBLICATION` compares what would be
 *   published after a publication of the named duties (those at their working values, every
 *   other duty at its published values).
 * - **Classification.** An overlap is `AUTHORIZED` when an ACTIVE authorization for the pair
 *   applies (owner decisions O1, O2):
 *   - its recorded programs equal the duties' frozen programs;
 *   - STANDING: both duties' attribution dates on or after `valid_from` (if any);
 *   - TEMPORARY: both attribution dates within `[valid_from, valid_to]`;
 *   - ONE_TIME: both duties named, each current interval within its approved interval;
 *   - a duty of an organization-managed slot needs an organization-scope approval.
 *   Otherwise `UNAUTHORIZED`.
 * - **Slot management (Batch 4.5B-1 PB8, PB9)** is read in the same state as the duties:
 *   `WORKING` the working management; `PUBLISHED` the published slot revision's;
 *   `POST_PUBLICATION` the working management of the slots in `slots` (published by the same
 *   operation) and the published one of every other slot. An unpublished management draft never
 *   changes `PUBLISHED` or `POST_PUBLICATION` authorization. A duty whose slot has no valid
 *   published revision (none, or CANCELLED) has no known management there, and no
 *   authorization applies to its overlaps (fail closed).
 */
export type OverlapState =
  | { kind: 'WORKING' }
  | { kind: 'PUBLISHED' }
  | {
      kind: 'POST_PUBLICATION';
      ids: readonly string[];
      /** Slots the same operation publishes (their working management becomes published). */
      slots?: readonly string[];
    };

/** The slot management each overlap state reads (PB8). */
function managementView(state: OverlapState): SlotManagementView {
  if (state.kind === 'POST_PUBLICATION') {
    return { kind: 'POST_PUBLICATION', slots: state.slots ?? [] };
  }
  return { kind: state.kind };
}

export interface OverlapRow {
  person_id: string;
  x_id: string;
  y_id: string;
  /** Batch 3.4B: `OCCURRENCE`, or `COVERAGE` (a substitute's coverage; only with includeCoverage). */
  x_kind: 'OCCURRENCE' | 'COVERAGE';
  y_kind: 'OCCURRENCE' | 'COVERAGE';
  x_assignment: string;
  y_assignment: string;
  x_program: string;
  y_program: string;
  x_date: Date;
  y_date: Date;
  x_start: Date;
  x_end: Date;
  y_start: Date;
  y_end: Date;
  x_location: string | null;
  y_location: string | null;
  x_slot: string | null;
  y_slot: string | null;
  x_label: string | null;
  y_label: string | null;
  overlap_start: Date;
  overlap_end: Date;
  authorization_id: string | null;
}

export interface OverlapFilter {
  /** Persons to examine (required unless `onlyIds` is given). */
  readonly personIds?: readonly string[];
  /** Only pairs where at least one side is one of these duties. */
  readonly onlyIds?: readonly string[];
  /** Overlaps intersecting `[from, to)`. */
  readonly from?: Date;
  readonly to?: Date;
  /**
   * Batch 3.4B (I7 for coverage): also compare the substitutes' coverage as items of their
   * substitute assignments (working: DRAFT/CONFIRMED; published: published CONFIRMED;
   * post-publication: named coverage at its working status, the rest as published). Off by
   * default, so the Batch 3.3 overlap list and revocation paths stay duty-only (P34B-13).
   */
  readonly includeCoverage?: boolean;
}

/** The duty intervals of a state (one row per live duty). */
function stateSql(state: OverlapState, persons: Prisma.Sql, win: Prisma.Sql): Prisma.Sql {
  if (state.kind === 'WORKING') {
    return Prisma.sql`
      SELECT o.id, 'OCCURRENCE' AS kind, o.person_id, o.assignment_id, o.program_id,
             o.local_date, o.slot_id,
             o.start_at AS s, o.end_at AS e, o.work_location_id AS loc, o.label AS label
      FROM shift_occurrences o
      WHERE o.status <> 'CANCELLED' AND ${persons}
        AND tstzrange(o.start_at, o.end_at, '[)') && ${win}`;
  }
  if (state.kind === 'PUBLISHED') {
    return Prisma.sql`
      SELECT o.id, 'OCCURRENCE' AS kind, o.person_id, o.assignment_id, o.program_id,
             o.local_date, o.slot_id,
             o.published_start_at AS s, o.published_end_at AS e, r.work_location_id AS loc,
             r.label AS label
      FROM shift_occurrences o
      JOIN shift_occurrence_revisions r
        ON r.occurrence_id = o.id AND r.revision = o.published_revision
      WHERE o.published_live AND ${persons}
        AND tstzrange(o.published_start_at, o.published_end_at, '[)') && ${win}`;
  }
  const ids = [...state.ids];
  return Prisma.sql`
    SELECT o.id, 'OCCURRENCE' AS kind, o.person_id, o.assignment_id, o.program_id,
           o.local_date, o.slot_id,
           o.start_at AS s, o.end_at AS e, o.work_location_id AS loc, o.label AS label
    FROM shift_occurrences o
    WHERE o.id = ANY(${ids}::uuid[]) AND o.status <> 'CANCELLED' AND ${persons}
      AND tstzrange(o.start_at, o.end_at, '[)') && ${win}
    UNION ALL
    SELECT o.id, 'OCCURRENCE', o.person_id, o.assignment_id, o.program_id, o.local_date,
           o.slot_id, o.published_start_at, o.published_end_at, r.work_location_id, r.label
    FROM shift_occurrences o
    JOIN shift_occurrence_revisions r
      ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE o.published_live AND NOT (o.id = ANY(${ids}::uuid[])) AND ${persons}
      AND tstzrange(o.published_start_at, o.published_end_at, '[)') && ${win}`;
}

/**
 * Batch 3.4B: the substitutes' coverage of a state, as items of their substitute assignments
 * (program = the covered duty's, S12; date = the duty's attribution date; location and label
 * = the covered duty's working values). Intervals are immutable (P34B-1).
 */
function coverageStateSql(state: OverlapState, persons: Prisma.Sql, win: Prisma.Sql): Prisma.Sql {
  const base = (where: Prisma.Sql) => Prisma.sql`
    SELECT c.id, 'COVERAGE' AS kind, c.substitute_person_id AS person_id,
           c.substitute_assignment_id AS assignment_id, c.program_id, o.local_date, o.slot_id,
           c.start_at AS s, c.end_at AS e, o.work_location_id AS loc, o.label AS label
    FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
    WHERE ${where} AND ${persons} AND tstzrange(c.start_at, c.end_at, '[)') && ${win}`;
  if (state.kind === 'WORKING') return base(Prisma.sql`c.status IN ('DRAFT', 'CONFIRMED')`);
  if (state.kind === 'PUBLISHED') return base(Prisma.sql`c.published_status = 'CONFIRMED'`);
  const ids = [...state.ids];
  return base(Prisma.sql`CASE WHEN c.id = ANY(${ids}::uuid[])
                              THEN c.status IN ('DRAFT', 'CONFIRMED')
                              ELSE c.published_status = 'CONFIRMED' END`);
}

/**
 * Overlapping pairs (x, y) with x.assignment < y.assignment (each pair once), classified.
 * Callers hold the Person row locks when the result decides a write (publication, approval).
 */
export async function overlapPairs(
  reader: Reader,
  state: OverlapState,
  filter: OverlapFilter,
): Promise<OverlapRow[]> {
  const onlyIds = filter.onlyIds ? [...filter.onlyIds] : null;
  const personIds = filter.personIds ? [...filter.personIds] : null;
  const personsOf = (column: Prisma.Sql) =>
    personIds !== null
      ? Prisma.sql`${column} = ANY(${personIds}::uuid[])`
      : filter.includeCoverage
        ? Prisma.sql`${column} IN (SELECT person_id FROM shift_occurrences
                                   WHERE id = ANY(${onlyIds ?? []}::uuid[])
                                   UNION SELECT substitute_person_id FROM coverage_assignments
                                   WHERE id = ANY(${onlyIds ?? []}::uuid[]))`
        : Prisma.sql`${column} IN (SELECT person_id FROM shift_occurrences
                                   WHERE id = ANY(${onlyIds ?? []}::uuid[]))`;
  const persons = personsOf(Prisma.raw('o.person_id'));
  // Only the predicates in use are emitted (no `param IS NULL OR …`): Prisma reuses prepared
  // statements, and a generic plan over optional predicates scans far more than needed.
  const and = (parts: Prisma.Sql[]) =>
    parts.length === 0 ? Prisma.sql`TRUE` : Prisma.join(parts, ' AND ');
  // The window as a range (a missing bound is unbounded), matching the gist indexes on
  // (person, interval) and (person, published interval).
  const win = Prisma.sql`tstzrange(${filter.from ?? null}::timestamptz, ${filter.to ?? null}::timestamptz, '()')`;
  const pairWindow: Prisma.Sql[] = [];
  if (filter.from) pairWindow.push(Prisma.sql`least(x.e, y.e) > ${filter.from}::timestamptz`);
  if (filter.to) pairWindow.push(Prisma.sql`greatest(x.s, y.s) < ${filter.to}::timestamptz`);
  if (onlyIds !== null) {
    pairWindow.push(Prisma.sql`(x.id = ANY(${onlyIds}::uuid[]) OR y.id = ANY(${onlyIds}::uuid[]))`);
  }
  // PB8/PB9: a side's slot permits the authorization when it is program-managed, or
  // organization-managed and the approval is organization-wide, in the state compared. An
  // unknown management (NULL) permits none.
  const view = managementView(state);
  const slotPermits = (slot: Prisma.Sql) => Prisma.sql`(${slot} IS NULL
    OR ${slotManagementSql(slot, view)} IN ('PROGRAM',
         CASE WHEN a.approver_scope = 'ORGANIZATION' THEN 'ORGANIZATION' END))`;
  const items = filter.includeCoverage
    ? Prisma.sql`${stateSql(state, persons, win)}
      UNION ALL ${coverageStateSql(state, personsOf(Prisma.raw('c.substitute_person_id')), win)}`
    : stateSql(state, persons, win);
  return reader.$queryRaw<OverlapRow[]>`
    WITH d AS MATERIALIZED (${items}),
    pairs AS (
      SELECT x.person_id, x.id AS x_id, y.id AS y_id, x.kind AS x_kind, y.kind AS y_kind,
             x.assignment_id AS x_assignment,
             y.assignment_id AS y_assignment, x.program_id AS x_program,
             y.program_id AS y_program, x.local_date AS x_date, y.local_date AS y_date,
             x.s AS x_start, x.e AS x_end, y.s AS y_start, y.e AS y_end, x.loc AS x_location,
             y.loc AS y_location, x.slot_id AS x_slot, y.slot_id AS y_slot,
             x.label AS x_label, y.label AS y_label,
             greatest(x.s, y.s) AS overlap_start, least(x.e, y.e) AS overlap_end
      FROM d x JOIN d y
        ON y.person_id = x.person_id AND x.assignment_id < y.assignment_id
       AND tstzrange(x.s, x.e, '[)') && tstzrange(y.s, y.e, '[)')
      WHERE ${and(pairWindow)}
    )
    SELECT p.*,
      (SELECT a.id FROM overlap_authorizations a
       WHERE a.status = 'ACTIVE' AND a.person_id = p.person_id
         AND a.assignment_a_id = p.x_assignment AND a.assignment_b_id = p.y_assignment
         AND a.program_a_id = p.x_program AND a.program_b_id = p.y_program
         AND ${slotPermits(Prisma.raw('p.x_slot'))} AND ${slotPermits(Prisma.raw('p.y_slot'))}
         AND CASE a.kind
               WHEN 'STANDING' THEN a.valid_from IS NULL
                 OR (p.x_date >= a.valid_from AND p.y_date >= a.valid_from)
               WHEN 'TEMPORARY' THEN p.x_date BETWEEN a.valid_from AND a.valid_to
                 AND p.y_date BETWEEN a.valid_from AND a.valid_to
               ELSE (CASE WHEN p.x_kind = 'OCCURRENCE'
                     THEN EXISTS (SELECT 1 FROM overlap_authorization_occurrences ox
                            WHERE ox.authorization_id = a.id AND ox.occurrence_id = p.x_id
                              AND p.x_start >= ox.approved_start_at AND p.x_end <= ox.approved_end_at)
                     ELSE EXISTS (SELECT 1 FROM overlap_authorization_coverages cx
                            WHERE cx.authorization_id = a.id AND cx.coverage_id = p.x_id
                              AND p.x_start >= cx.approved_start_at AND p.x_end <= cx.approved_end_at)
                     END)
                AND (CASE WHEN p.y_kind = 'OCCURRENCE'
                     THEN EXISTS (SELECT 1 FROM overlap_authorization_occurrences oy
                            WHERE oy.authorization_id = a.id AND oy.occurrence_id = p.y_id
                              AND p.y_start >= oy.approved_start_at AND p.y_end <= oy.approved_end_at)
                     ELSE EXISTS (SELECT 1 FROM overlap_authorization_coverages cy
                            WHERE cy.authorization_id = a.id AND cy.coverage_id = p.y_id
                              AND p.y_start >= cy.approved_start_at AND p.y_end <= cy.approved_end_at)
                     END)
             END
       ORDER BY a.kind, a.id LIMIT 1) AS authorization_id
    FROM pairs p
    ORDER BY p.overlap_start, p.x_id, p.y_id`;
}

/** Two known, different work locations at the same time (ARCHITECTURE §7.3). */
export function differentLocations(r: OverlapRow): boolean {
  return r.x_location !== null && r.y_location !== null && r.x_location !== r.y_location;
}

/** What a publication of `publishing` would leave, for the duties in `subjects`. */
export interface PublicationOverlapCheck {
  /** Subject duties in at least one unauthorized overlap after the publication. */
  readonly unauthorized: string[];
  /** Subject duties in an authorized overlap at two different known work locations. */
  readonly differentLocations: string[];
  /**
   * PB8: slots published by the operation whose management change leaves one of their already
   * published duties (or its published coverage) in an unauthorized overlap. The duty is not
   * named (it is not part of the publication); the slot is.
   */
  readonly unauthorizedSlots: string[];
  /**
   * Phase 3 D-5: for each reported subject, the other side of each overlap that made it
   * reported (`unauthorized`: an unauthorized overlap; otherwise an authorized one at different
   * locations). Only with the `counterparts` option. Internal only (the read audit of BUSY
   * disclosures); never returned to a client.
   */
  readonly counterparts?: readonly OverlapCounterpart[];
}

/** Phase 3 D-5: the other side of a reported subject's overlap (internal ids). */
export interface OverlapCounterpart {
  readonly subject: string;
  readonly kind: 'OCCURRENCE' | 'COVERAGE';
  readonly id: string;
  readonly unauthorized: boolean;
}

/**
 * Batch 3.3 publication gate (S9, S10): classify the overlaps that would be PUBLISHED after
 * publishing `publishing` (the post-publication state), reporting only `subjects` (the
 * caller's own in-set duties; the other side is never disclosed). Callers hold the Person
 * locks of the subjects, which also serialize authorization approval and revocation.
 *
 * Batch 4.5B-1 (PB8): `slots` are the responsibility slots the same operation publishes. Their
 * working management is the post-publication one, so their already published duties and
 * published coverage (not otherwise subjects) are checked too: publishing a management change
 * may withdraw a program-scope authorization from them. Callers hold those Persons' locks as
 * well (the publication's superset lock covers every holder and substitute of a pending slot's
 * duties).
 */
export async function publicationOverlapCheck(
  reader: Reader,
  publishing: readonly string[],
  subjects: readonly string[],
  options: {
    readonly includeCoverage?: boolean;
    readonly slots?: readonly string[];
    /** D-5: also return the other side of each reported overlap (internal ids). */
    readonly counterparts?: boolean;
  } = {},
): Promise<PublicationOverlapCheck> {
  const slots = [...new Set(options.slots ?? [])].sort();
  // PB8: the published duties (and published coverage, when compared) of the published slots
  // whose management changes with this publication (working differs from published).
  const bySlot = new Map<string, string>();
  if (slots.length > 0) {
    const changing = Prisma.sql`(SELECT ms.id FROM responsibility_slots ms
      WHERE ms.id = ANY(${slots}::uuid[])
        AND ms.management::text IS DISTINCT FROM
            ${slotManagementSql(Prisma.raw('ms.id'), { kind: 'PUBLISHED' })})`;
    const extra = options.includeCoverage
      ? await reader.$queryRaw<{ id: string; slot_id: string }[]>`
          SELECT o.id, o.slot_id FROM shift_occurrences o
          WHERE o.slot_id IN ${changing} AND o.published_live
          UNION ALL
          SELECT c.id, o.slot_id FROM coverage_assignments c
          JOIN shift_occurrences o ON o.id = c.occurrence_id
          WHERE o.slot_id IN ${changing} AND c.published_status = 'CONFIRMED'`
      : await reader.$queryRaw<{ id: string; slot_id: string }[]>`
          SELECT o.id, o.slot_id FROM shift_occurrences o
          WHERE o.slot_id IN ${changing} AND o.published_live`;
    const named = new Set(subjects);
    for (const r of extra) if (!named.has(r.id)) bySlot.set(r.id, r.slot_id);
  }
  const extras = [...bySlot.keys()].sort();
  const all = [...subjects, ...extras];
  if (all.length === 0) return { unauthorized: [], differentLocations: [], unauthorizedSlots: [] };
  // Lossless window: every pair includes a subject, so both sides intersect the span of the
  // subjects' intervals (the subjects are published at their working values; the slots'
  // already published duties and coverage keep their published ones).
  const span = options.includeCoverage
    ? await reader.$queryRaw<{ f: Date | null; t: Date | null }[]>`
        SELECT min(f) AS f, max(t) AS t FROM (
          SELECT start_at AS f, end_at AS t FROM shift_occurrences
          WHERE id = ANY(${[...subjects]}::uuid[]) AND status <> 'CANCELLED'
          UNION ALL
          SELECT start_at, end_at FROM coverage_assignments
          WHERE id = ANY(${[...subjects]}::uuid[]) AND status IN ('DRAFT', 'CONFIRMED')
          UNION ALL
          SELECT published_start_at, published_end_at FROM shift_occurrences
          WHERE id = ANY(${extras}::uuid[]) AND published_live
          UNION ALL
          SELECT start_at, end_at FROM coverage_assignments
          WHERE id = ANY(${extras}::uuid[]) AND published_status = 'CONFIRMED') x`
    : await reader.$queryRaw<{ f: Date | null; t: Date | null }[]>`
        SELECT min(f) AS f, max(t) AS t FROM (
          SELECT start_at AS f, end_at AS t FROM shift_occurrences
          WHERE id = ANY(${[...subjects]}::uuid[]) AND status <> 'CANCELLED'
          UNION ALL
          SELECT published_start_at, published_end_at FROM shift_occurrences
          WHERE id = ANY(${extras}::uuid[]) AND published_live) x`;
  const from = span[0]?.f ?? null;
  const to = span[0]?.t ?? null;
  if (from === null || to === null) {
    return { unauthorized: [], differentLocations: [], unauthorizedSlots: [] };
  }
  const rows = await overlapPairs(
    reader,
    { kind: 'POST_PUBLICATION', ids: publishing, slots },
    { onlyIds: all, from, to, includeCoverage: options.includeCoverage === true },
  );
  // PB8: a slot is reported only for an overlap of its already published duty or coverage
  // that the same publication WITHOUT the slots' management change would leave authorized and
  // that is unauthorized with it: the management change withdraws the authorization. An overlap
  // unauthorized for another reason (no approval, a subject's new interval) is not attributed to
  // the slot (review L3).
  const authorizedWithout = new Set<string>();
  if (extras.length > 0) {
    for (const r of await overlapPairs(
      reader,
      { kind: 'POST_PUBLICATION', ids: publishing, slots: [] },
      { onlyIds: extras, from, to, includeCoverage: options.includeCoverage === true },
    )) {
      if (r.authorization_id !== null) authorizedWithout.add(`${r.x_id}|${r.y_id}`);
    }
  }
  const wanted = new Set(subjects);
  const unauthorized = new Set<string>();
  const remote = new Set<string>();
  const slotProblems = new Set<string>();
  const counterparts: OverlapCounterpart[] = [];
  for (const r of rows) {
    if (r.authorization_id === null && authorizedWithout.has(`${r.x_id}|${r.y_id}`)) {
      for (const id of [r.x_id, r.y_id]) {
        const slot = bySlot.get(id);
        if (slot !== undefined) slotProblems.add(slot);
      }
    }
    const target =
      r.authorization_id === null ? unauthorized : differentLocations(r) ? remote : null;
    if (target === null) continue;
    const flagged = r.authorization_id === null;
    if (wanted.has(r.x_id)) {
      target.add(r.x_id);
      counterparts.push({ subject: r.x_id, kind: r.y_kind, id: r.y_id, unauthorized: flagged });
    }
    if (wanted.has(r.y_id)) {
      target.add(r.y_id);
      counterparts.push({ subject: r.y_id, kind: r.x_kind, id: r.x_id, unauthorized: flagged });
    }
  }
  return {
    unauthorized: [...unauthorized].sort(),
    differentLocations: [...remote].filter((id) => !unauthorized.has(id)).sort(),
    unauthorizedSlots: [...slotProblems].sort(),
    // D-5: a subject reported as unauthorized is reported for its unauthorized overlaps only.
    ...(options.counterparts
      ? {
          counterparts: counterparts.filter((c) => c.unauthorized || !unauthorized.has(c.subject)),
        }
      : {}),
  };
}
