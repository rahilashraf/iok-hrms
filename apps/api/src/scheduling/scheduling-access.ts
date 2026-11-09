import type { EffectiveGrant } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  assignmentCoveredSql,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  personCoveredSql,
  reaches,
} from '../workforce/scope-coverage.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * Scheduling reach (Phase 3, Batch 3.1A; ARCHITECTURE §8.1, PERMISSIONS-AND-SCOPES §3–§5).
 *
 * A duty or template is reached through ITS ASSIGNMENT with the Phase 2 assignment predicate
 * (`assignmentCoveredSql`): ORGANIZATION covers everything; PROGRAM covers current or upcoming
 * ACTIVE assignments in the scope program (a duty's program is frozen at creation, S17, and
 * transfers are refused while live duties exist, so the two agree); ASSIGNED_PEOPLE covers the
 * assignments the anchor currently supervises (generally or by assignment, P40), including
 * their past duties (S19). Duties of ended assignments are organization-wide only (P22, S19).
 * Age protection applies in the same SQL (`workforce.read_minors`). SELF grants are ignored on
 * these routes (the own schedule is `/me/schedule`, Batch 3.5).
 *
 * - **Visible** (reads): `schedules.read` covers the assignment and age protection allows the
 *   Person.
 * - **Working access** (manager's working copy and every write): `schedules.manage` covers the
 *   assignment AND `workforce.read` covers the Person (managers must see whom they schedule)
 *   AND age protection allows the Person. Visible readers without it see published revisions
 *   only (none exist before Batch 3.2).
 *
 * The SQL builders are the `listPredicate()` side; lists and single reads use the SAME
 * predicate, so they always agree (schedule parity test).
 */
export interface ScheduleAccess {
  readonly read: Coverage;
  readonly manage: Coverage;
  readonly workforceRead: Coverage;
  readonly minors: Coverage;
}

export async function scheduleAccess(
  reader: Reader,
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
): Promise<ScheduleAccess> {
  const c = await coverageFor(reader, auth.user.id, nonSelf(grants), [
    'schedules.read',
    'schedules.manage',
    'workforce.read',
    'workforce.read_minors',
  ] as const);
  return {
    read: c['schedules.read'],
    manage: c['schedules.manage'],
    workforceRead: c['workforce.read'],
    minors: c['workforce.read_minors'],
  };
}

/**
 * Below organization scope, a record (template or duty) whose frozen program (S17) is no longer
 * its assignment's program is organization-wide only: a program never inherits another
 * program's schedule history through a transfer (security review L1, PERMISSIONS-AND-SCOPES §3).
 * `recordProgram` is a constant internal column reference (e.g. `o.program_id`), never input.
 */
function sameProgramSql(c: Coverage, alias: string, recordProgram?: string): Prisma.Sql {
  if (c.org || !recordProgram) return Prisma.sql`TRUE`;
  return Prisma.raw(`${recordProgram} = ${alias}.program_id`);
}

/** SQL: the assignment `alias` (and its Person; and the record, if given) is visible. */
export function scheduleVisibleSql(
  acc: ScheduleAccess,
  alias: string,
  today: string,
  recordProgram?: string,
): Prisma.Sql {
  if (!reaches(acc.read)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${assignmentCoveredSql(acc.read, alias, today)}
    AND ${sameProgramSql(acc.read, alias, recordProgram)}
    AND ${minorOkSql(acc.minors, Prisma.raw(`${alias}.person_id`), today)})`;
}

/** SQL: the caller has working (manager) access to the assignment `alias` (and the record). */
export function scheduleWorkingSql(
  acc: ScheduleAccess,
  alias: string,
  today: string,
  recordProgram?: string,
): Prisma.Sql {
  if (!reaches(acc.manage) || !reaches(acc.workforceRead)) return Prisma.sql`FALSE`;
  const person = Prisma.raw(`${alias}.person_id`);
  return Prisma.sql`(${assignmentCoveredSql(acc.manage, alias, today)}
    AND ${sameProgramSql(acc.manage, alias, recordProgram)}
    AND ${personCoveredSql(acc.workforceRead, person, today)}
    AND ${minorOkSql(acc.minors, person, today)})`;
}
