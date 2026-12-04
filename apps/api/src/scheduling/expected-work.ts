import type { ExpectedWorkSegment } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Interval } from './coverage-intervals.js';
import { type DutyProjection, projectDuty, publishedProjection } from './coverage-projection.js';
import { overlapPairs } from './overlap-detection.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.5: the `ExpectedWorkSegment` derivation (ARCHITECTURE §14.1; R12.3; S42), the Phase 4
 * contract. **Derived, never stored**, from PUBLISHED state only (published revisions, published
 * `RELEASED` requests, published `CONFIRMED` coverage), reusing the 3.4B `publishedProjection`:
 *
 * - `ORIGINAL`: the holder's published interval minus the union of published `RELEASED`
 *   request intervals (`EXPLORING` never releases the holder);
 * - `COVERAGE`: each published `CONFIRMED` coverage interval of the substitute;
 * - `UNCOVERED`: published `RELEASED` minus published `CONFIRMED` (`personId`/`assignmentId`
 *   null; returned with the holder's duties, never attributed to anyone).
 *
 * Intervals are half-open instants, so overnight duties and DST transitions need no local
 * arithmetic; `localDate` is the duty's attribution date (America/Toronto). Nothing here infers
 * attendance or hours: "scheduled" never implies "present". Phase 4 calls `forPerson` directly
 * (no HTTP); the read endpoint filters the result by the caller's access.
 */
export interface DerivedSegment extends ExpectedWorkSegment {
  /** Internal: whose assignment decides visibility (the holder's for UNCOVERED). */
  readonly accessAssignmentId: string;
  /**
   * Internal: the other side of each authorized overlap behind `overlapAuthorizationIds`, so a
   * reader can keep an id only when that side is visible to it too (3.3: an overlap is disclosed
   * only when both sides are visible). Phase 4 ignores it.
   */
  readonly overlapSides: readonly OverlapSide[];
  /**
   * Internal (Batch 4.4, 4.4-Q2): the published revisions the segment was derived from, so a
   * presence confirmation can record its exact expectation. COVERAGE: the coverage's published
   * revision; ORIGINAL: null. `releaseRequests`: for ORIGINAL (and UNCOVERED), the published
   * RELEASED requests of the occurrence (id and published revision); empty for COVERAGE. Not part
   * of the public HTTP contract.
   */
  readonly coverageRevision: number | null;
  readonly releaseRequests: readonly { readonly id: string; readonly revision: number }[];
}

export interface OverlapSide {
  readonly authorizationId: string;
  readonly assignmentId: string;
  readonly programId: string;
}

interface DutyRow {
  id: string;
  person_id: string;
  revision: number;
  assignment_id: string;
  program_id: string;
  position_id: string;
  work_location_id: string | null;
  slot_id: string | null;
  label: string | null;
  local_date: Date;
}

/** Published duties and coverage of a Person whose attribution date is in `[from, to]`. */
export async function forPerson(
  reader: Reader,
  personId: string,
  from: string,
  to: string,
  /**
   * Batch 4.5A (internal): `overlaps: false` skips the `overlapAuthorizationIds` enrichment
   * (left empty). The attendance derivation classifies overlaps itself, as of each instant
   * (Q2), and never uses these current-status ids. `coverSought: false` skips the EXPLORING
   * read (informational; `coverSought` stays false). Defaults: both enriched, as before.
   */
  options: { readonly overlaps?: boolean; readonly coverSought?: boolean } = {},
): Promise<DerivedSegment[]> {
  const duties = await reader.$queryRaw<DutyRow[]>`
    SELECT o.id, o.person_id, o.published_revision AS revision, r.assignment_id, r.program_id,
           r.position_id, r.work_location_id, r.slot_id, r.label, r.local_date
    FROM shift_occurrences o
    JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE o.person_id = ${personId}::uuid AND o.published_live
      AND r.local_date BETWEEN ${from}::date AND ${to}::date`;
  const covered = await reader.$queryRaw<CoveredRow[]>`
    SELECT o.id, o.person_id, o.published_revision AS revision, r.assignment_id, r.program_id,
           r.position_id, r.work_location_id, r.slot_id, r.label, r.local_date,
           c.id AS coverage_id, c.substitute_assignment_id, sa.position_id AS substitute_position_id
    FROM coverage_assignments c
    JOIN assignments sa ON sa.id = c.substitute_assignment_id
    JOIN shift_occurrences o ON o.id = c.occurrence_id
    JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE c.substitute_person_id = ${personId}::uuid AND c.published_status = 'CONFIRMED'
      AND o.published_live AND r.local_date BETWEEN ${from}::date AND ${to}::date`;
  const projections = new Map(
    (
      await publishedProjection(reader, [...duties.map((d) => d.id), ...covered.map((c) => c.id)])
    ).map((p) => [p.occurrenceId, p]),
  );
  // R12.3 coverSought: an EXPLORING request (working state; informational only) overlapping an
  // ORIGINAL segment. Never absence.
  const exploring =
    duties.length === 0 || options.coverSought === false
      ? []
      : await reader.$queryRaw<{ occurrence_id: string; s: Date; e: Date }[]>`
          SELECT occurrence_id, start_at AS s, end_at AS e FROM coverage_requirements
          WHERE occurrence_id = ANY(${duties.map((d) => d.id)}::uuid[])
            AND release_state = 'EXPLORING'`;
  const out = assembleSegments(personId, duties, covered, projections, exploring);
  // §14.1: the authorizations that make an overlap of this segment legitimate (3.3 classifier on
  // published state, coverage included). Only overlaps that intersect the segment count, so a
  // holder released from the overlapping part carries none.
  const timed = out.filter((x) => x.role !== 'UNCOVERED');
  if (timed.length > 1 && options.overlaps !== false) {
    const lo = new Date(Math.min(...timed.map((x) => Date.parse(x.startAt))));
    const hi = new Date(Math.max(...timed.map((x) => Date.parse(x.endAt))));
    const pairs = await overlapPairs(
      reader,
      { kind: 'PUBLISHED' },
      { personIds: [personId], from: lo, to: hi, includeCoverage: true },
    );
    for (const seg of timed) {
      const item = seg.role === 'COVERAGE' ? seg.coverageAssignmentId : seg.occurrenceId;
      const s = Date.parse(seg.startAt);
      const e = Date.parse(seg.endAt);
      const ids = new Set<string>();
      const sides: OverlapSide[] = [];
      for (const pr of pairs) {
        if (pr.authorization_id === null) continue;
        if (pr.x_id !== item && pr.y_id !== item) continue;
        if (pr.overlap_start.getTime() < e && pr.overlap_end.getTime() > s) {
          ids.add(pr.authorization_id);
          const other = pr.x_id === item ? 'y' : 'x';
          sides.push({
            authorizationId: pr.authorization_id,
            assignmentId: other === 'x' ? pr.x_assignment : pr.y_assignment,
            programId: other === 'x' ? pr.x_program : pr.y_program,
          });
        }
      }
      const mut = seg as unknown as {
        overlapAuthorizationIds: string[];
        overlapSides: OverlapSide[];
      };
      mut.overlapAuthorizationIds = [...ids].sort();
      mut.overlapSides = sides;
    }
  }
  return sortSegments(out);
}

/**
 * Kiosk capture performance remediation (O2): the published segments of ONE occurrence that
 * belong to `personId` (ORIGINAL when the Person holds it, COVERAGE for each of the Person's
 * published CONFIRMED coverage pieces; the occurrence's UNCOVERED pieces too, as `forPerson`
 * returns them), with the occurrence's published attribution date, in ONE statement.
 *
 * Exactly the rows `forPerson(reader, personId, date, date, { overlaps: false })` derives for
 * this occurrence, where `date` is the occurrence's published `local_date`, read in the same
 * statement:
 * - the published revision (`o.published_revision`) of a `published_live` occurrence only, so
 *   drafts, unpublished changes and cancelled duties are absent (null when not live);
 * - the holder's row only when `o.person_id` is the Person; coverage only where
 *   `substitute_person_id` is the Person and `published_status = 'CONFIRMED'`, with the
 *   substitute assignment's position (the inner join `forPerson` uses);
 * - the projection inputs `publishedProjection` reads (published start, end and liveness;
 *   published RELEASED requests by id; published CONFIRMED coverage by start, then id) are
 *   computed by the same {@link projectDuty}, and the segments by the same assembly.
 * A segment of one occurrence never depends on another occurrence's rows (the projection and
 * the assembly are per occurrence, and the overlap enrichment is off), so restricting the read
 * to one occurrence is exact. `coverSought` (the EXPLORING read) is not computed and stays false:
 * it is informational, and no presence consumer reads it.
 */
export async function forOccurrence(
  reader: Reader,
  personId: string,
  occurrenceId: string,
): Promise<{ localDate: string; segments: DerivedSegment[] } | null> {
  type Json<T> = T[] | null;
  const rows = await reader.$queryRaw<
    (DutyRow & {
      s: Date | null;
      e: Date | null;
      live: boolean;
      requests: Json<{ id: string; s: string; e: string; revision: number }>;
      coverage: Json<{
        id: string;
        person_id: string;
        assignment_id: string;
        position_id: string;
        s: string;
        e: string;
        revision: number;
      }>;
    })[]
  >`
    SELECT o.id, o.person_id, o.published_revision AS revision, r.assignment_id, r.program_id,
           r.position_id, r.work_location_id, r.slot_id, r.label, r.local_date,
           o.published_start_at AS s, o.published_end_at AS e, o.published_live AS live,
           (SELECT json_agg(json_build_object('id', q.id, 's', q.published_start_at,
                              'e', q.published_end_at, 'revision', q.published_revision)
                            ORDER BY q.id)
              FROM coverage_requirements q
             WHERE q.occurrence_id = o.id AND q.published_release_state = 'RELEASED') AS requests,
           (SELECT json_agg(json_build_object('id', c.id, 'person_id', c.substitute_person_id,
                              'assignment_id', c.substitute_assignment_id,
                              'position_id', sa.position_id, 's', c.start_at, 'e', c.end_at,
                              'revision', c.published_revision)
                            ORDER BY c.start_at, c.id)
              FROM coverage_assignments c
              JOIN assignments sa ON sa.id = c.substitute_assignment_id
             WHERE c.occurrence_id = o.id AND c.published_status = 'CONFIRMED') AS coverage
    FROM shift_occurrences o
    JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE o.id = ${occurrenceId}::uuid AND o.published_live`;
  const row = rows[0];
  if (!row) return null;
  const at = (v: string) => new Date(v);
  const requests = (row.requests ?? []).map((q) => ({ ...q, s: at(q.s), e: at(q.e) }));
  const coverage = (row.coverage ?? []).map((c) => ({ ...c, s: at(c.s), e: at(c.e) }));
  const projection = projectDuty(row, requests, coverage);
  const duty: DutyRow = {
    id: row.id,
    person_id: row.person_id,
    revision: row.revision,
    assignment_id: row.assignment_id,
    program_id: row.program_id,
    position_id: row.position_id,
    work_location_id: row.work_location_id,
    slot_id: row.slot_id,
    label: row.label,
    local_date: row.local_date,
  };
  const duties = row.person_id === personId ? [duty] : [];
  const covered: CoveredRow[] = coverage
    .filter((c) => c.person_id === personId)
    .map((c) => ({
      ...duty,
      coverage_id: c.id,
      substitute_assignment_id: c.assignment_id,
      substitute_position_id: c.position_id,
    }));
  if (duties.length === 0 && covered.length === 0) {
    return { localDate: fromDbDate(row.local_date), segments: [] };
  }
  const segments = assembleSegments(personId, duties, covered, new Map([[row.id, projection]]), []);
  return { localDate: fromDbDate(row.local_date), segments: sortSegments(segments) };
}

/** The public shape (drops the internal access fields). */
export function publicSegment(s: DerivedSegment): ExpectedWorkSegment {
  const {
    accessAssignmentId: _hidden,
    overlapSides: _sides,
    coverageRevision: _coverageRevision,
    releaseRequests: _releaseRequests,
    ...rest
  } = s;
  return rest;
}

type CoveredRow = DutyRow & {
  coverage_id: string;
  substitute_assignment_id: string;
  substitute_position_id: string;
};

const SEGMENT_ROLE_ORDER = { ORIGINAL: 0, COVERAGE: 1, UNCOVERED: 2 } as const;

/** The canonical segment order of {@link forPerson} (start, role, occurrence). */
function sortSegments(out: DerivedSegment[]): DerivedSegment[] {
  return out.sort(
    (a, b) =>
      a.startAt.localeCompare(b.startAt) ||
      SEGMENT_ROLE_ORDER[a.role] - SEGMENT_ROLE_ORDER[b.role] ||
      a.occurrenceId.localeCompare(b.occurrenceId),
  );
}

/**
 * Kiosk capture performance remediation (O2): the pure segment assembly of {@link forPerson}
 * (before the optional overlap enrichment), shared with {@link forOccurrence} so both derive
 * segments with the same code from the same published rows.
 */
function assembleSegments(
  personId: string,
  duties: readonly DutyRow[],
  covered: readonly CoveredRow[],
  projections: ReadonlyMap<string, DutyProjection>,
  exploring: readonly { occurrence_id: string; s: Date; e: Date }[],
): DerivedSegment[] {
  const out: DerivedSegment[] = [];
  const base = (d: DutyRow) => ({
    programId: d.program_id,
    workLocationId: d.work_location_id,
    occurrenceId: d.id,
    occurrenceRevision: d.revision,
    dutyGroupId: null,
    slotId: d.slot_id,
    localDate: fromDbDate(d.local_date),
    label: d.label,
  });
  const iso = (i: Interval) => ({
    startAt: new Date(i.start).toISOString(),
    endAt: new Date(i.end).toISOString(),
  });
  for (const d of duties) {
    const p = projections.get(d.id);
    if (!p) continue;
    for (const i of p.holder) {
      out.push({
        ...base(d),
        ...iso(i),
        personId: d.person_id,
        assignmentId: d.assignment_id,
        positionId: d.position_id,
        role: 'ORIGINAL',
        coverageAssignmentId: null,
        coverSought: exploring.some(
          (x) => x.occurrence_id === d.id && x.s.getTime() < i.end && x.e.getTime() > i.start,
        ),
        overlapAuthorizationIds: [],
        accessAssignmentId: d.assignment_id,
        overlapSides: [],
        coverageRevision: null,
        releaseRequests: p.releasedRequests,
      });
    }
    for (const i of p.uncovered) {
      out.push({
        ...base(d),
        ...iso(i),
        personId: null,
        assignmentId: null,
        positionId: d.position_id,
        role: 'UNCOVERED',
        coverageAssignmentId: null,
        coverSought: false,
        overlapAuthorizationIds: [],
        accessAssignmentId: d.assignment_id,
        overlapSides: [],
        coverageRevision: null,
        releaseRequests: p.releasedRequests,
      });
    }
  }
  for (const c of covered) {
    const s = projections.get(c.id)?.substitutes.find((x) => x.coverageId === c.coverage_id);
    if (!s) continue;
    out.push({
      ...base(c),
      ...iso(s.interval),
      personId,
      assignmentId: c.substitute_assignment_id,
      // P35-15: Phase 4 resolves policy per assignment.
      positionId: c.substitute_position_id,
      role: 'COVERAGE',
      coverageAssignmentId: c.coverage_id,
      coverSought: false,
      overlapAuthorizationIds: [],
      accessAssignmentId: c.substitute_assignment_id,
      overlapSides: [],
      coverageRevision: s.revision,
      releaseRequests: [],
    });
  }
  return out;
}
