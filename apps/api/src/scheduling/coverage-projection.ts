import type { Prisma } from '../generated/prisma/client.js';
import { type Interval, subtract, union } from './coverage-intervals.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.4B (R12.3): who is expected for a published duty, from the PUBLISHED state only:
 *
 * - holder expected = O.published − ⋃ (published RELEASED requests of O);
 * - each substitute expected = their published CONFIRMED coverage;
 * - uncovered = ⋃ (published RELEASED) − ⋃ (published CONFIRMED coverage).
 *
 * EXPLORING, WITHDRAWN, CANCELLED, PROPOSED, DRAFT and unpublished changes never enter it. This
 * is the internal calculation Phase 4 will build on; Batch 3.4B exposes no API for it (the
 * board shows the uncovered gaps).
 */
export interface DutyProjection {
  readonly occurrenceId: string;
  readonly holderPersonId: string;
  readonly holder: Interval[];
  readonly substitutes: {
    coverageId: string;
    personId: string;
    assignmentId: string;
    interval: Interval;
    /** Batch 4.4 (4.4-Q2): the coverage's published revision. */
    revision: number;
  }[];
  /**
   * Batch 4.4 (4.4-Q2): the published RELEASED requests (id and published revision) the holder's
   * intervals were derived from, ordered by id.
   */
  readonly releasedRequests: { id: string; revision: number }[];
  readonly uncovered: Interval[];
}

export async function publishedProjection(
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
  return duties.map((d) =>
    projectDuty(
      d,
      requests.filter((q) => q.occurrence_id === d.id),
      coverage.filter((c) => c.occurrence_id === d.id),
    ),
  );
}

/** One duty's published state, as {@link publishedProjection} reads it. */
export interface ProjectionDutyRow {
  readonly id: string;
  readonly person_id: string;
  readonly s: Date | null;
  readonly e: Date | null;
  readonly live: boolean;
}

/**
 * Kiosk capture performance remediation (O2): the pure projection of ONE duty, shared by
 * {@link publishedProjection} and the single-occurrence kiosk read, so both compute it with the
 * same code. `requests` are the duty's published RELEASED requests ordered by id; `coverage` its
 * published CONFIRMED coverage ordered by start, then id (the order `publishedProjection` reads).
 */
export function projectDuty(
  d: ProjectionDutyRow,
  requests: readonly { id: string; s: Date; e: Date; revision: number }[],
  coverage: readonly {
    id: string;
    person_id: string;
    assignment_id: string;
    s: Date;
    e: Date;
    revision: number;
  }[],
): DutyProjection {
  const iv = (s: Date, e: Date): Interval => ({ start: s.getTime(), end: e.getTime() });
  const released = union(requests.map((q) => iv(q.s, q.e)));
  const confirmed = coverage.map((c) => iv(c.s, c.e));
  const live = d.live && d.s !== null && d.e !== null;
  return {
    occurrenceId: d.id,
    holderPersonId: d.person_id,
    holder: live && d.s && d.e ? subtract([iv(d.s, d.e)], released) : [],
    substitutes: live
      ? coverage.map((c) => ({
          coverageId: c.id,
          personId: c.person_id,
          assignmentId: c.assignment_id,
          interval: iv(c.s, c.e),
          revision: c.revision,
        }))
      : [],
    uncovered: live ? subtract(released, confirmed) : [],
    releasedRequests: live ? requests.map((q) => ({ id: q.id, revision: q.revision })) : [],
  };
}
