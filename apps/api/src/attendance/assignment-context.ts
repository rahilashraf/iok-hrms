import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import type { SqlDate } from '../workforce/scope-coverage.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Historical assignment context (Phase 4, Batch 4.1A; Owner decisions H1–H3).
 *
 * `assignment_context_history` records an assignment's position and program as half-open
 * instant intervals [validFrom, validTo), written by database triggers at the authoritative
 * transition instant (H1). This module answers two questions from those rows, and nothing else:
 *
 * - **At an instant** ({@link contextAt}): the one interval containing it. The contract later
 *   batches use (attendance capture records instants). Unknown or unreliable history is
 *   returned as such, never replaced by the current values.
 * - **On an organization-local date** ({@link dayContext}): every interval touching that day.
 *   A day touched by more than one context is **ambiguous** (H2): no context is chosen at
 *   midnight, at the start or at the end of the day.
 *
 * Each row's local date span is computed in SQL from the organization time zone
 * ({@link contextDateSpanSql}); an interval ending exactly at local midnight does not touch the
 * following day.
 */

export interface ContextInterval {
  readonly positionId: string | null;
  readonly programId: string | null;
  readonly reliable: boolean;
  readonly provenance: string;
  /** null: since the assignment was created. */
  readonly validFrom: Date | null;
  /** null: the current interval. */
  readonly validTo: Date | null;
  /** Organization-local first date the interval touches (null: unbounded). */
  readonly fromDate: string | null;
  /** Organization-local last date the interval touches (null: unbounded). */
  readonly toDate: string | null;
}

export type DayContext =
  | {
      readonly kind: 'SINGLE';
      readonly positionId: string;
      readonly programId: string;
      /**
       * Owner decision 4.1A-Q1: true when any part of the date relies on legacy context
       * reconstructed from pre-4.1A revisions (provenance RECONSTRUCTED). Such context is used
       * as reliable, but it cannot prove that no unrecorded direct-SQL position change happened
       * before the migration; later derivation batches must surface it, never treat it as
       * verified post-migration context.
       */
      readonly reconstructed: boolean;
    }
  /** More than one position or program on the date (H2). */
  | { readonly kind: 'AMBIGUOUS'; readonly positionIds: string[]; readonly programIds: string[] }
  /** Some part of the date has no reliable recorded context (legacy history, H1 provenance). */
  | { readonly kind: 'UNKNOWN' };

export type InstantContext =
  | {
      readonly kind: 'KNOWN';
      readonly positionId: string;
      readonly programId: string;
      readonly provenance: string;
    }
  | { readonly kind: 'UNKNOWN' };

const touches = (i: ContextInterval, date: string) =>
  (i.fromDate === null || i.fromDate <= date) && (i.toDate === null || date <= i.toDate);

/** The context of an assignment on one organization-local date (H2). */
export function dayContext(intervals: readonly ContextInterval[], date: string): DayContext {
  const today = intervals.filter((i) => touches(i, date));
  if (today.length === 0 || today.some((i) => !i.reliable)) return { kind: 'UNKNOWN' };
  const positionIds = [...new Set(today.map((i) => i.positionId as string))].sort();
  const programIds = [...new Set(today.map((i) => i.programId as string))].sort();
  if (positionIds.length === 1 && programIds.length === 1) {
    return {
      kind: 'SINGLE',
      positionId: positionIds[0]!,
      programId: programIds[0]!,
      reconstructed: today.some((i) => i.provenance === 'RECONSTRUCTED'),
    };
  }
  return { kind: 'AMBIGUOUS', positionIds, programIds };
}

/** The context of an assignment at one instant (half-open intervals). */
export function contextAt(intervals: readonly ContextInterval[], instant: Date): InstantContext {
  const t = instant.getTime();
  const found = intervals.filter(
    (i) =>
      (i.validFrom === null || i.validFrom.getTime() <= t) &&
      (i.validTo === null || t < i.validTo.getTime()),
  );
  const only = found[0];
  if (found.length !== 1 || !only || !only.reliable) return { kind: 'UNKNOWN' };
  return {
    kind: 'KNOWN',
    positionId: only.positionId as string,
    programId: only.programId as string,
    provenance: only.provenance,
  };
}

/**
 * SQL: the organization-local first and last dates a history row `alias` touches, as
 * `from_date` / `to_date` columns. The interval is half-open, so its last touched instant is one
 * millisecond (the column precision) before `valid_to`.
 */
export function contextDateSpanSql(alias: string, tz: string): Prisma.Sql {
  const h = Prisma.raw(alias);
  return Prisma.sql`
    CASE WHEN ${h}.valid_from IS NULL THEN NULL ELSE (${h}.valid_from AT TIME ZONE ${tz})::date END AS from_date,
    CASE WHEN ${h}.valid_to IS NULL THEN NULL
         ELSE ((${h}.valid_to - interval '1 millisecond') AT TIME ZONE ${tz})::date END AS to_date`;
}

/** SQL: the history row `alias` touches the organization-local `date`. */
export function contextTouchesDateSql(alias: string, tz: string, date: SqlDate): Prisma.Sql {
  const h = Prisma.raw(alias);
  return Prisma.sql`(
    (${h}.valid_from IS NULL OR (${h}.valid_from AT TIME ZONE ${tz})::date <= ${date}::date)
    AND (${h}.valid_to IS NULL
         OR ((${h}.valid_to - interval '1 millisecond') AT TIME ZONE ${tz})::date >= ${date}::date))`;
}

/**
 * SQL (S4 correction): on the organization-local `date`, the assignment `alias` had exactly one
 * reliable program context, and that program is in `programs`. Any unknown part of the day, a
 * second program on the day, or a program outside `programs` is FALSE (fail closed, H2).
 * Owner decision 4.1A-Q1 (conservative historical authorization): reconstructed legacy context
 * (limited provenance) never establishes PROGRAM scope; organization-wide readers and SELF
 * are unaffected.
 */
export function historicalProgramCoveredSql(
  programs: readonly string[],
  alias: string,
  tz: string,
  date: SqlDate,
): Prisma.Sql {
  if (programs.length === 0) return Prisma.sql`FALSE`;
  const a = Prisma.raw(alias);
  return Prisma.sql`(
    EXISTS (SELECT 1 FROM assignment_context_history hc
            WHERE hc.assignment_id = ${a}.id AND ${contextTouchesDateSql('hc', tz, date)})
    AND NOT EXISTS (
      SELECT 1 FROM assignment_context_history hc
      WHERE hc.assignment_id = ${a}.id AND ${contextTouchesDateSql('hc', tz, date)}
        AND (NOT hc.reliable OR hc.program_id IS NULL OR hc.provenance = 'RECONSTRUCTED'
             OR NOT (hc.program_id = ANY(${[...programs]}::uuid[]))))
    AND (SELECT count(DISTINCT hc.program_id) FROM assignment_context_history hc
         WHERE hc.assignment_id = ${a}.id AND ${contextTouchesDateSql('hc', tz, date)}) = 1)`;
}

type Reader = Prisma.TransactionClient | PrismaService;

interface IntervalRow {
  assignment_id: string;
  position_id: string | null;
  program_id: string | null;
  reliable: boolean;
  provenance: string;
  valid_from: Date | null;
  valid_to: Date | null;
  from_date: Date | null;
  to_date: Date | null;
}

const isoDate = (d: Date | null) => (d === null ? null : fromDbDate(d));

/**
 * The history intervals of `assignmentIds` touching the local dates `[from, to]` (or every
 * interval when no range is given), keyed by assignment, in one statement.
 */
export async function loadContextIntervals(
  reader: Reader,
  tz: string,
  assignmentIds: readonly string[],
  range?: { readonly from: string; readonly to: string },
): Promise<Map<string, ContextInterval[]>> {
  const out = new Map<string, ContextInterval[]>();
  if (assignmentIds.length === 0) return out;
  const rows = await reader.$queryRaw<IntervalRow[]>`
    SELECT * FROM (
      SELECT h.assignment_id, h.position_id, h.program_id, h.reliable, h.provenance,
             h.valid_from, h.valid_to, ${contextDateSpanSql('h', tz)}
      FROM assignment_context_history h
      WHERE h.assignment_id = ANY(${[...new Set(assignmentIds)]}::uuid[])) s
    WHERE ${
      range
        ? Prisma.sql`(s.from_date IS NULL OR s.from_date <= ${range.to}::date)
                     AND (s.to_date IS NULL OR s.to_date >= ${range.from}::date)`
        : Prisma.sql`TRUE`
    }
    ORDER BY s.assignment_id, s.valid_from NULLS FIRST`;
  for (const r of rows) {
    const list = out.get(r.assignment_id) ?? [];
    list.push({
      positionId: r.position_id,
      programId: r.program_id,
      reliable: r.reliable,
      provenance: r.provenance,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      fromDate: isoDate(r.from_date),
      toDate: isoDate(r.to_date),
    });
    out.set(r.assignment_id, list);
  }
  return out;
}
