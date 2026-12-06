import type { PermissionKey } from '@iok/contracts';
import { AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * A local date: a `YYYY-MM-DD` string (bound as a parameter), or, from Batch 4.6-min A, an SQL
 * date expression (for example a column) embedded as a fragment. Type-only widening: string
 * callers produce exactly the same statement as before.
 */
export type SqlDate = string | Prisma.Sql;

/**
 * Scope coverage for workforce reads and assignment changes (Phase 2, Batch 2.8;
 * ARCHITECTURE §8.2–§8.4, decisions P22, P40).
 *
 * A {@link Coverage} summarizes, for ONE permission, the caller's grants that can reach other
 * people's workforce records:
 * - `org`: an ORGANIZATION grant holds the permission (covers everything);
 * - `programs`: ACTIVE programs named by PROGRAM grants holding it;
 * - `anchor`: the caller's own linked, ACTIVE Person, if an ASSIGNED_PEOPLE grant holding the
 *   permission is anchored exactly there (any other anchor covers nothing).
 *
 * SELF grants never count here: on workforce routes other than `/me/*` SELF covers nothing
 * (Batch 2.5 decision). DEPARTMENT has no resolver and is never counted.
 *
 * The SQL builders below are the `listPredicate()` side; `AuthorizationService.grantsCover`
 * with the PROGRAM and ASSIGNED_PEOPLE resolvers is the `covers()` side. They are written
 * independently and must agree (parity test, `test/scope-parity.int-spec.ts`).
 */
export interface Coverage {
  readonly org: boolean;
  readonly programs: readonly string[];
  readonly anchor: string | null;
}

export const NO_COVERAGE: Coverage = Object.freeze({ org: false, programs: [], anchor: null });

/** Whether the coverage can reach anything at all. */
export function reaches(c: Coverage): boolean {
  return c.org || c.programs.length > 0 || c.anchor !== null;
}

/** Whether only unit scopes (no organization grant) give this coverage. */
export function unitOnly(c: Coverage): boolean {
  return !c.org && reaches(c);
}

/**
 * Inside a mutation (after the actor's grants are re-read under the lock): the actor must
 * still hold the permission at some scope that can reach records (organization, an active
 * program, or a valid anchor), or the request is `403` (audited) before any lookup. The route
 * guard checked the same at the start of the request; this closes the window for a grant
 * revoked or expired since (ARCHITECTURE §8.6).
 */
export function assertReaches(c: Coverage, permission: PermissionKey, where: string): void {
  if (reaches(c)) return;
  throw new AccessRefusal('FORBIDDEN', 'You do not have permission to perform this action.', {
    action: 'access.denied',
    details: { required: [permission], where },
  });
}

/** Grants other than SELF (SELF covers only `/me/*`). */
export function nonSelf(grants: readonly EffectiveGrant[]): EffectiveGrant[] {
  return grants.filter((g) => g.scopeType !== 'SELF');
}

/**
 * Coverage for each permission, from grants re-read by the caller, validated against the
 * database in ONE statement: the account's live link (and whether that Person is ACTIVE) and
 * which granted programs are ACTIVE. Fails closed.
 */
export async function coverageFor<K extends PermissionKey>(
  reader: Reader,
  userId: string,
  grants: readonly EffectiveGrant[],
  permissions: readonly K[],
): Promise<Record<K, Coverage>> {
  const unit = grants.filter((g) => g.scopeType === 'PROGRAM' || g.scopeType === 'ASSIGNED_PEOPLE');
  let livePerson: string | null = null;
  let activePrograms = new Set<string>();
  if (unit.length > 0) {
    const programIds = unit
      .filter((g) => g.scopeType === 'PROGRAM' && g.scopeId !== null)
      .map((g) => g.scopeId as string);
    const rows = await reader.$queryRaw<{ person_id: string | null; active_programs: string[] }[]>`
      SELECT (SELECT u.person_id FROM users u JOIN persons p ON p.id = u.person_id
              WHERE u.id = ${userId}::uuid AND p.status = 'ACTIVE') AS person_id,
             ARRAY(SELECT id FROM programs WHERE id = ANY(${programIds}::uuid[]) AND status = 'ACTIVE')
               AS active_programs`;
    livePerson = rows[0]?.person_id ?? null;
    activePrograms = new Set(rows[0]?.active_programs ?? []);
  }
  const result = {} as Record<K, Coverage>;
  for (const permission of permissions) {
    const holding = grants.filter((g) => g.permissions.has(permission));
    const programs = [
      ...new Set(
        holding
          .filter((g) => g.scopeType === 'PROGRAM' && g.scopeId && activePrograms.has(g.scopeId))
          .map((g) => g.scopeId as string),
      ),
    ].sort();
    const anchored = holding.some(
      (g) => g.scopeType === 'ASSIGNED_PEOPLE' && livePerson !== null && g.scopeId === livePerson,
    );
    result[permission] = {
      org: holding.some((g) => g.scopeType === 'ORGANIZATION'),
      programs,
      anchor: anchored ? livePerson : null,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// SQL (listPredicate). Every fragment is parameterized; `today` is the API's local date.
// ---------------------------------------------------------------------------

/** SQL: assignment `alias` is ACTIVE and current or upcoming on `today` (P22). */
export function openSql(alias: string, today: SqlDate): Prisma.Sql {
  return Prisma.sql`${Prisma.raw(alias)}.status = 'ACTIVE'
    AND (${Prisma.raw(alias)}.end_date IS NULL OR ${Prisma.raw(alias)}.end_date >= ${today}::date)`;
}

/** SQL: supervision `alias` is in effect on `today` (started, not ended, ACTIVE). */
function inEffectSql(alias: string, today: SqlDate): Prisma.Sql {
  return Prisma.sql`${Prisma.raw(alias)}.status = 'ACTIVE' AND ${Prisma.raw(alias)}.start_date <= ${today}::date
    AND (${Prisma.raw(alias)}.end_date IS NULL OR ${Prisma.raw(alias)}.end_date >= ${today}::date)`;
}

/**
 * SQL: the Person (`personId`, an SQL expression) is covered: ORGANIZATION; or a current or
 * upcoming ACTIVE assignment in a covered program; or the anchor supervises them now,
 * generally or through one of their current or upcoming assignments (P40).
 */
export function personCoveredSql(c: Coverage, personId: Prisma.Sql, today: string): Prisma.Sql {
  if (c.org) return Prisma.sql`TRUE`;
  const parts: Prisma.Sql[] = [];
  if (c.programs.length > 0) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM assignments ca
      WHERE ca.person_id = ${personId} AND ca.program_id = ANY(${[...c.programs]}::uuid[])
        AND ${openSql('ca', today)})`);
  }
  if (c.anchor !== null) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM supervision_relationships cs
      LEFT JOIN assignments csa ON csa.id = cs.assignment_id
      WHERE cs.supervisor_person_id = ${c.anchor}::uuid AND ${inEffectSql('cs', today)}
        AND (cs.supervisee_person_id = ${personId}
             OR (csa.person_id = ${personId} AND ${openSql('csa', today)})))`);
  }
  return parts.length === 0 ? Prisma.sql`FALSE` : Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

/**
 * SQL: the assignment `alias` (an `assignments` row) is covered: ORGANIZATION; or it is
 * current or upcoming and ACTIVE and either in a covered program, or the anchor supervises it,
 * or supervises its holder generally (P40).
 */
export function assignmentCoveredSql(c: Coverage, alias: string, today: SqlDate): Prisma.Sql {
  if (c.org) return Prisma.sql`TRUE`;
  const parts: Prisma.Sql[] = [];
  if (c.programs.length > 0) {
    parts.push(Prisma.sql`${Prisma.raw(alias)}.program_id = ANY(${[...c.programs]}::uuid[])`);
  }
  if (c.anchor !== null) {
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM supervision_relationships cs
      WHERE cs.supervisor_person_id = ${c.anchor}::uuid AND ${inEffectSql('cs', today)}
        AND (cs.assignment_id = ${Prisma.raw(alias)}.id
             OR cs.supervisee_person_id = ${Prisma.raw(alias)}.person_id))`);
  }
  if (parts.length === 0) return Prisma.sql`FALSE`;
  return Prisma.sql`(${openSql(alias, today)} AND (${Prisma.join(parts, ' OR ')}))`;
}

/** SQL: the Person (`personId`) is age-protected on `today` (the shared predicate). */
export function protectedPersonSql(personId: Prisma.Sql, today: string): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM persons pp LEFT JOIN person_protected_details pd ON pd.person_id = pp.id
    WHERE pp.id = ${personId}
      AND person_age_protected(pp.age_category, pd.date_of_birth, ${today}::date))`;
}

/**
 * SQL: the Person may be shown as far as age protection goes: not age-protected, or
 * `workforce.read_minors` covers them. `protectedSql` may pass a cheaper equivalent of
 * {@link protectedPersonSql} when the Person's rows are already joined.
 */
export function minorOkSql(
  minors: Coverage,
  personId: Prisma.Sql,
  today: string,
  protectedSql: Prisma.Sql = protectedPersonSql(personId, today),
): Prisma.Sql {
  if (minors.org) return Prisma.sql`TRUE`;
  if (!reaches(minors)) return Prisma.sql`NOT ${protectedSql}`;
  return Prisma.sql`(NOT ${protectedSql} OR ${personCoveredSql(minors, personId, today)})`;
}

/** SQL: the Person is visible (covered by `read`, and age protection satisfied). */
export function personVisibleSql(
  read: Coverage,
  minors: Coverage,
  personId: Prisma.Sql,
  today: string,
  protectedSql?: Prisma.Sql,
): Prisma.Sql {
  if (!reaches(read)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${personCoveredSql(read, personId, today)}
    AND ${minorOkSql(minors, personId, today, protectedSql)})`;
}

/**
 * SQL: the assignment `alias` is visible: covered by `read`, and its holder satisfies age
 * protection (`read_minors` must cover the holder, ARCHITECTURE §8.2).
 */
export function assignmentVisibleSql(
  read: Coverage,
  minors: Coverage,
  alias: string,
  today: string,
): Prisma.Sql {
  if (!reaches(read)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${assignmentCoveredSql(read, alias, today)}
    AND ${minorOkSql(minors, Prisma.raw(`${alias}.person_id`), today)})`;
}
