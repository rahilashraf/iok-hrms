import {
  contextTouchesDateSql,
  historicalProgramCoveredSql,
} from '../attendance/assignment-context.js';
import { Prisma } from '../generated/prisma/client.js';
import { assignmentCoveredSql, type Coverage, type SqlDate } from '../workforce/scope-coverage.js';
import type { PairFacts } from './attendance-day-view.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 4.5B-2: attendance-only historical read authorization (OD-1, OD-2, OD-5; Q15).
 *
 * Composes the existing exported helpers without changing them (`openSql`,
 * `assignmentCoveredSql` and `assertMayResolve` are untouched, so no other workforce or
 * attendance route widens):
 *
 * - **Valid on the date (OD-1):** the assignment and its engagement are not CANCELLED and in
 *   effect on the date (`start_date <= date <= end_date`, open end allowed). An ended assignment
 *   stays readable for the dates it covered; a CANCELLED one never grants access.
 * - **PROGRAM:** `historicalProgramCoveredSql` on the date (one reliable, non-reconstructed
 *   program within the reader's current grants; a transfer day or unknown context fails closed).
 * - **ASSIGNED_PEOPLE (OD-2):** supervision in effect on the date (ACTIVE, started on or before
 *   it, not ended), through the reader's current linked Person (`coverageFor` anchor) and
 *   current grant. Supervision begun after the date never counts.
 * - **Reliable program:** the assignment's single reliable, non-reconstructed program on the date
 *   (any program), or NULL: used for the frozen-program check and the aggregate.
 */
export function assignmentValidOnDateSql(alias: string, date: SqlDate): Prisma.Sql {
  const a = Prisma.raw(alias);
  return Prisma.sql`(${a}.status = 'ACTIVE' AND ${a}.start_date <= ${date}::date
    AND (${a}.end_date IS NULL OR ${a}.end_date >= ${date}::date)
    AND EXISTS (SELECT 1 FROM engagements ve WHERE ve.id = ${a}.engagement_id
                AND ve.status = 'ACTIVE' AND ve.start_date <= ${date}::date
                AND (ve.end_date IS NULL OR ve.end_date >= ${date}::date)))`;
}

/** SQL scalar: the single reliable, non-reconstructed program of `alias` on `date`, else NULL. */
export function reliableProgramSql(alias: string, tz: string, date: SqlDate): Prisma.Sql {
  const a = Prisma.raw(alias);
  return Prisma.sql`(SELECT CASE WHEN count(*) > 0
        AND count(*) FILTER (WHERE NOT rp.reliable OR rp.program_id IS NULL
                                   OR rp.provenance = 'RECONSTRUCTED') = 0
        AND count(DISTINCT rp.program_id) = 1
      THEN min(rp.program_id::text)::uuid END
    FROM assignment_context_history rp
    WHERE rp.assignment_id = ${a}.id AND ${contextTouchesDateSql('rp', tz, date)})`;
}

/**
 * The facts of every assignment of the Person on each of `dates`, for the reader `read`
 * (`attendance.read` coverage, non-SELF grants). One statement per date; dates are few (D±1).
 */
export async function loadPairs(
  reader: Reader,
  read: Coverage,
  personId: string,
  tz: string,
  dates: readonly string[],
): Promise<Map<string, PairFacts>> {
  const out = new Map<string, PairFacts>();
  for (const d of [...new Set(dates)]) {
    const supervision =
      read.anchor === null
        ? Prisma.sql`FALSE`
        : assignmentCoveredSql({ org: false, programs: [], anchor: read.anchor }, 'a', d);
    const rows = await reader.$queryRaw<
      {
        id: string;
        valid: boolean;
        by_program: boolean;
        by_supervision: boolean;
        reliable_program: string | null;
      }[]
    >`
      SELECT a.id, ${assignmentValidOnDateSql('a', d)} AS valid,
             ${historicalProgramCoveredSql(read.programs, 'a', tz, d)} AS by_program,
             ${supervision} AS by_supervision,
             ${reliableProgramSql('a', tz, d)} AS reliable_program
      FROM assignments a WHERE a.person_id = ${personId}::uuid`;
    for (const r of rows) {
      out.set(`${r.id}|${d}`, {
        valid: r.valid,
        byProgram: r.by_program,
        bySupervision: r.by_supervision,
        reliableProgram: r.reliable_program,
      });
    }
  }
  return out;
}

/** Whether any assignment is covered on `date` (the CLIPPED gate), by the reader's routes. */
export function anyCoveredOnDate(pairs: ReadonlyMap<string, PairFacts>, date: string): boolean {
  for (const [key, p] of pairs) {
    if (!key.endsWith(`|${date}`)) continue;
    if (p.valid && (p.bySupervision || (p.byProgram && p.reliableProgram !== null))) return true;
  }
  return false;
}
