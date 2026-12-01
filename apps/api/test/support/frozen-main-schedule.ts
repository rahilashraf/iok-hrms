/* eslint-disable */
// Kiosk capture performance remediation (review Low-1): a FROZEN copy of approved main's
// `forPerson` and `publishedProjection` (2d23134), so the O2 differential reference is
// independent of the projection and assembly this branch extracted into shared functions.
// Copied verbatim except: renamed, and the overlap enrichment (never used with
// `overlaps: false`, the only mode the presence path uses) is omitted. Do not refactor.
import { fromDbDate } from '../../src/common/local-date.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { type Interval, subtract, union } from '../../src/scheduling/coverage-intervals.js';
import type { DutyProjection } from '../../src/scheduling/coverage-projection.js';
import type { DerivedSegment } from '../../src/scheduling/expected-work.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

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

async function frozenPublishedProjection(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<DutyProjection[]> {
  if (occurrenceIds.length === 0) return [];
  const ids = [...new Set(occurrenceIds)];
  const duties = await reader.$queryRaw<
    { id: string; person_id: string; s: Date | null; e: Date | null; live: boolean }[]
  >`
    SELECT id, person_id, published_start_at AS s, published_end_at AS e, published_live AS live
    FROM shift_occurrences WHERE id = ANY(${ids}::uuid[]) ORDER BY id`;
  const requests = await reader.$queryRaw<
    { id: string; occurrence_id: string; s: Date; e: Date; revision: number }[]
  >`
    SELECT id, occurrence_id, published_start_at AS s, published_end_at AS e,
           published_revision AS revision
    FROM coverage_requirements
    WHERE occurrence_id = ANY(${ids}::uuid[]) AND published_release_state = 'RELEASED'
    ORDER BY id`;
  const coverage = await reader.$queryRaw<
    {
      id: string;
      occurrence_id: string;
      person_id: string;
      assignment_id: string;
      s: Date;
      e: Date;
      revision: number;
    }[]
  >`
    SELECT id, occurrence_id, substitute_person_id AS person_id,
           substitute_assignment_id AS assignment_id, start_at AS s, end_at AS e,
           published_revision AS revision
    FROM coverage_assignments
    WHERE occurrence_id = ANY(${ids}::uuid[]) AND published_status = 'CONFIRMED'
    ORDER BY start_at, id`;
  const iv = (s: Date, e: Date): Interval => ({ start: s.getTime(), end: e.getTime() });
  return duties.map((d) => {
    const released = union(
      requests.filter((q) => q.occurrence_id === d.id).map((q) => iv(q.s, q.e)),
    );
    const mine = coverage.filter((c) => c.occurrence_id === d.id);
    const confirmed = mine.map((c) => iv(c.s, c.e));
    const live = d.live && d.s !== null && d.e !== null;
    return {
      occurrenceId: d.id,
      holderPersonId: d.person_id,
      holder: live && d.s && d.e ? subtract([iv(d.s, d.e)], released) : [],
      substitutes: live
        ? mine.map((c) => ({
            coverageId: c.id,
            personId: c.person_id,
            assignmentId: c.assignment_id,
            interval: iv(c.s, c.e),
            revision: c.revision,
          }))
        : [],
      uncovered: live ? subtract(released, confirmed) : [],
      releasedRequests: live
        ? requests
            .filter((q) => q.occurrence_id === d.id)
            .map((q) => ({ id: q.id, revision: q.revision }))
        : [],
    };
  });
}

export async function frozenForPerson(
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
  options: { readonly overlaps: false; readonly coverSought?: boolean },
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
      await frozenPublishedProjection(reader, [
        ...duties.map((d) => d.id),
        ...covered.map((c) => c.id),
      ])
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
  const roleOrder = { ORIGINAL: 0, COVERAGE: 1, UNCOVERED: 2 } as const;
  return out.sort(
    (a, b) =>
      a.startAt.localeCompare(b.startAt) ||
      roleOrder[a.role] - roleOrder[b.role] ||
      a.occurrenceId.localeCompare(b.occurrenceId),
  );
}
