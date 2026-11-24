import type { ExpectedWorkSegment } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Interval } from './coverage-intervals.js';
import { publishedProjection } from './coverage-projection.js';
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
  const covered = await reader.$queryRaw<
    (DutyRow & {
      coverage_id: string;
      substitute_assignment_id: string;
      substitute_position_id: string;
    })[]
  >`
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
  const roleOrder = { ORIGINAL: 0, COVERAGE: 1, UNCOVERED: 2 } as const;
  return out.sort(
    (a, b) =>
      a.startAt.localeCompare(b.startAt) ||
      roleOrder[a.role] - roleOrder[b.role] ||
      a.occurrenceId.localeCompare(b.occurrenceId),
  );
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
