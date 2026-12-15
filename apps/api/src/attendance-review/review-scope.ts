import { historicalProgramCoveredSql } from '../attendance/assignment-context.js';
import {
  assignmentValidOnDateSql,
  reliableProgramSql,
} from '../attendance-read/attendance-read-access.js';
import { Prisma } from '../generated/prisma/client.js';
import { assignmentCoveredSql, type Coverage, reaches } from '../workforce/scope-coverage.js';

/**
 * Batch 4.6-min A: who may see and review attendance exceptions and correction requests
 * (OPEN-DECISIONS §0o D1, D2; PERMISSIONS-AND-SCOPES §3). One SQL definition serves lists,
 * detail reads and writes, so a list can never show what a write would refuse to find, or the
 * reverse.
 *
 * **D1 (every affected assignment on every affected date):** a unit-scoped coverage covers a
 * set of (assignment, date) pairs when every pair is covered, and every date has at least one
 * assignment in effect (a date without one needs ORGANIZATION scope). A pair is covered:
 * - PROGRAM: the assignment's single reliable, non-reconstructed program on the date is one of
 *   the caller's current programs (`historicalProgramCoveredSql`; a transfer day or unknown
 *   legacy context is never covered, Batch 4.1A S4);
 * - ASSIGNED_PEOPLE: the caller's current anchor supervises the assignment, or its holder, in a
 *   relationship in force on the date (OD-2; P4-D17).
 * "In effect" is `assignmentValidOnDateSql` (ACTIVE assignment and engagement whose dates
 * include the date; CANCELLED never counts), the 4.5B-2 rule. ORGANIZATION covers everything.
 */

/** The OD-4 Person-level types never available to PROGRAM or ASSIGNED_PEOPLE readers (D2). */
export const HIDDEN_FROM_SCOPED = [
  'UNSCHEDULED_ATTENDANCE',
  'AMBIGUOUS_ALLOCATION',
  'UNSCHEDULED_PRESENCE',
  'NETWORK_UNEXPECTED',
] as const;

/** Covered(a, d) for the alias `a` and the SQL date `d`, by PROGRAM history or supervision. */
function pairCoveredSql(c: Coverage, alias: string, tz: string, d: Prisma.Sql): Prisma.Sql {
  const supervision =
    c.anchor === null
      ? Prisma.sql`FALSE`
      : assignmentCoveredSql({ org: false, programs: [], anchor: c.anchor }, alias, d);
  return Prisma.sql`(${historicalProgramCoveredSql(c.programs, alias, tz, d)} OR ${supervision})`;
}

/**
 * SQL boolean: `c` covers EVERY assignment of the Person `personId` in effect on EVERY date of
 * `dates` (a subquery yielding one `date` column named `d`), and each date has one (D1).
 */
export function allAssignmentsCoveredSql(
  c: Coverage,
  personId: Prisma.Sql,
  dates: Prisma.Sql,
  tz: string,
): Prisma.Sql {
  if (c.org) return Prisma.sql`TRUE`;
  if (!reaches(c)) return Prisma.sql`FALSE`;
  const d = Prisma.sql`dd.d`;
  return Prisma.sql`(
    NOT EXISTS (SELECT 1 FROM (${dates}) dd
      WHERE NOT EXISTS (SELECT 1 FROM assignments va
                        WHERE va.person_id = ${personId} AND ${assignmentValidOnDateSql('va', d)}))
    AND NOT EXISTS (SELECT 1 FROM (${dates}) dd JOIN assignments ca ON ca.person_id = ${personId}
      WHERE ${assignmentValidOnDateSql('ca', d)}
        AND NOT ${pairCoveredSql(c, 'ca', tz, d)}))`;
}

/**
 * The affected local dates of the exception row `x` (a subquery with column `d`): its own date,
 * every organization-local date its session spans (start date to the date of its end, or of its
 * horizon while it has none; an end exactly at local midnight does not touch the next date) and
 * its event's date. More dates only ever make the rule stricter.
 */
export function exceptionDatesSql(x: string, tz: string): Prisma.Sql {
  const e = Prisma.raw(x);
  return Prisma.sql`SELECT DISTINCT z.d::date AS d FROM (
      SELECT ${e}.local_date AS d
      UNION ALL
      SELECT generate_series(ts.local_date,
               ((coalesce(ts.end_at, ts.horizon_at) - interval '1 millisecond') AT TIME ZONE ${tz})::date,
               interval '1 day')::date
      FROM timed_sessions ts WHERE ts.id = ${e}.session_id
      UNION ALL
      SELECT ev.local_date FROM attendance_events ev WHERE ev.id = ${e}.event_id) z`;
}

/**
 * SQL boolean: `c` covers the exception row `x` (D1).
 * - Person-level (`owner_program_id` NULL), and `UNAUTHORIZED_OVERLAP` (its partners are not
 *   stored): every assignment in effect on every affected date.
 * - Assignment-owned: the Person's assignments in effect on the exception's date whose reliable
 *   program on that date is the owner program; there must be at least one, and all covered.
 */
export function exceptionCoveredSql(c: Coverage, x: string, tz: string): Prisma.Sql {
  if (c.org) return Prisma.sql`TRUE`;
  if (!reaches(c)) return Prisma.sql`FALSE`;
  const e = Prisma.raw(x);
  const date = Prisma.sql`${e}.local_date`;
  const owned = Prisma.sql`(SELECT 1 FROM assignments oa
      WHERE oa.person_id = ${e}.person_id AND ${assignmentValidOnDateSql('oa', date)}
        AND ${reliableProgramSql('oa', tz, date)} = ${e}.owner_program_id`;
  return Prisma.sql`(CASE
    WHEN ${e}.owner_program_id IS NULL OR ${e}.type = 'UNAUTHORIZED_OVERLAP' THEN
      ${allAssignmentsCoveredSql(c, Prisma.sql`${e}.person_id`, exceptionDatesSql(x, tz), tz)}
    ELSE EXISTS ${owned})
      AND NOT EXISTS ${owned} AND NOT ${pairCoveredSql(c, 'oa', tz, date)})
    END)`;
}

/**
 * The Person-level types a partial reader may see minimally when their session is covered
 * (checkpoint §3.4; the 4.5B-2 day-view rule `CLIPPED_SESSION_LINKED`).
 */
export const SESSION_LINKED = [
  'MISSING_CLOCK_OUT',
  'BREAK_END_MISSING',
  'LONG_SESSION',
  'REQUIRED_BREAK_NOT_TAKEN',
] as const;

/**
 * SQL boolean: the exception's session holds a derived allocation piece the reader covers, by
 * the 4.5B-2 `covers` rule: a scheduled piece (never UNSCHEDULED) of an assignment valid on the
 * piece's date, covered by supervision on that date, or by PROGRAM history when the piece's
 * frozen program is the assignment's single reliable program on that date. Allocations exist
 * only inside CLOSED sessions, so an open or unresolved session never qualifies (as in the day
 * view, where its span has no length).
 */
function sessionCoveredSql(c: Coverage, x: string, tz: string): Prisma.Sql {
  const e = Prisma.raw(x);
  const d = Prisma.sql`al.local_date`;
  const byProgram =
    c.programs.length === 0
      ? Prisma.sql`FALSE`
      : Prisma.sql`(${historicalProgramCoveredSql(c.programs, 'ala', tz, d)}
          AND al.program_id = ${reliableProgramSql('ala', tz, d)})`;
  const bySupervision =
    c.anchor === null
      ? Prisma.sql`FALSE`
      : assignmentCoveredSql({ org: false, programs: [], anchor: c.anchor }, 'ala', d);
  return Prisma.sql`EXISTS (SELECT 1 FROM attendance_allocations al
      JOIN assignments ala ON ala.id = al.assignment_id
      WHERE al.session_id = ${e}.session_id AND al.person_id = ${e}.person_id
        AND al.role <> 'UNSCHEDULED' AND ${assignmentValidOnDateSql('ala', d)}
        AND (${bySupervision} OR ${byProgram}))`;
}

/**
 * SQL boolean: the exception row `x` may be read with `read` (D2; age protection separate).
 * Never an OD-4 type; otherwise when `read` covers it under D1, or, for a session-linked
 * Person-level type, when its session holds a piece the reader covers (shown MINIMAL; a write
 * still needs D1, so such a reader is refused `403`, AT77).
 */
export function exceptionVisibleSql(read: Coverage, x: string, tz: string): Prisma.Sql {
  if (read.org) return Prisma.sql`TRUE`;
  if (!reaches(read)) return Prisma.sql`FALSE`;
  const e = Prisma.raw(x);
  return Prisma.sql`(${e}.type::text <> ALL(${[...HIDDEN_FROM_SCOPED]}::text[])
    AND (${exceptionCoveredSql(read, x, tz)}
         OR (${e}.owner_program_id IS NULL AND ${e}.session_id IS NOT NULL
             AND ${e}.type::text = ANY(${[...SESSION_LINKED]}::text[])
             AND ${sessionCoveredSql(read, x, tz)})))`;
}

/**
 * SQL boolean: the Person `personId` had an assignment in effect on `date` whose reliable
 * program on that date is `programId` (the `programId` list filter). For a unit-scoped reader
 * (`cover` not ORGANIZATION) the assignment must also be one the reader covers on that date, so
 * probing another program's id never reveals which programs a Person held (review M1).
 */
export function personInProgramOnDateSql(
  personId: Prisma.Sql,
  date: Prisma.Sql,
  programId: string,
  tz: string,
  cover: Coverage,
): Prisma.Sql {
  const covered = cover.org ? Prisma.sql`TRUE` : pairCoveredSql(cover, 'pa', tz, date);
  return Prisma.sql`EXISTS (SELECT 1 FROM assignments pa
    WHERE pa.person_id = ${personId} AND ${assignmentValidOnDateSql('pa', date)}
      AND ${reliableProgramSql('pa', tz, date)} = ${programId}::uuid
      AND ${covered})`;
}

/**
 * Batch 4.6B: SQL boolean, `c` covers the assignment `alias` on the date `d` as an approval unit
 * (P4-D17, AT36, AT87). ORGANIZATION covers every assignment-day. Otherwise the assignment must be
 * in effect on the date (`assignmentValidOnDateSql`; CANCELLED never counts) and covered on that
 * date: PROGRAM by its single reliable, non-reconstructed program on the date (a transfer day or
 * unknown context fails closed), ASSIGNED_PEOPLE by supervision in force on the date (a supervisor
 * appointed afterwards never covers it).
 */
export function assignmentDayCoveredSql(
  c: Coverage,
  alias: string,
  tz: string,
  d: Prisma.Sql,
): Prisma.Sql {
  if (c.org) return Prisma.sql`TRUE`;
  if (!reaches(c)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${assignmentValidOnDateSql(alias, d)} AND ${pairCoveredSql(c, alias, tz, d)})`;
}
