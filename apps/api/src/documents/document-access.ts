import type { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  type Coverage,
  assignmentCoveredSql,
  coverageFor,
  minorOkSql,
  nonSelf,
  personCoveredSql,
  reaches,
} from '../workforce/scope-coverage.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * A caller's document authority for one request or transaction (Phase 2, Batch 2.10;
 * ARCHITECTURE §9.2, decisions P23 and P12c).
 *
 * - `read`, `manage`, `verify`: coverage of `documents.read`, `documents.manage` and
 *   `documents.verify` through ORGANIZATION, PROGRAM and ASSIGNED_PEOPLE grants. SELF grants
 *   never count here; the caller's own documents are reached only through `/me/documents`.
 * - `minors`: `workforce.read_minors` coverage. Age-protected and UNKNOWN-age Persons need it
 *   for every document route (the shared age-protection predicate).
 * - `restricted`: organization-wide `documents.read_restricted`. Restricted categories also
 *   need the other permission ORGANIZATION-wide (P23: never through unit scopes alone).
 */
export interface DocumentAccess {
  readonly read: Coverage;
  readonly manage: Coverage;
  readonly verify: Coverage;
  readonly minors: Coverage;
  readonly restricted: boolean;
}

export async function documentAccess(
  authz: AuthorizationService,
  reader: Reader,
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
): Promise<DocumentAccess> {
  const scoped = nonSelf(grants);
  const [cov, restricted] = await Promise.all([
    coverageFor(reader, auth.user.id, scoped, [
      'documents.read',
      'documents.manage',
      'documents.verify',
      'workforce.read_minors',
    ] as const),
    authz.grantsCover(scoped, auth, 'documents.read_restricted', ORGANIZATION_TARGET),
  ]);
  return {
    read: cov['documents.read'],
    manage: cov['documents.manage'],
    verify: cov['documents.verify'],
    minors: cov['workforce.read_minors'],
    restricted,
  };
}

/** SQL: the Person (`personId`) is reached by `c` and age protection is satisfied. */
export function personReachSql(
  c: Coverage,
  minors: Coverage,
  personId: Prisma.Sql,
  today: string,
): Prisma.Sql {
  if (!reaches(c)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${personCoveredSql(c, personId, today)} AND ${minorOkSql(minors, personId, today)})`;
}

/**
 * SQL: an assignment-linked document `d` was created on or after the most recent recorded
 * transfer of its assignment into the assignment's current program (transfer protection, like
 * R1 for supervision). Unit-scope readers of the new program do not inherit documents filed
 * under the previous program. When the assignment's history cannot support a cutoff (the
 * program changed outside the recorded history), every assignment-linked document is hidden
 * from unit scopes (fail closed). Organization-wide readers are not subject to this.
 */
function afterTransferSql(d: string, a: string): Prisma.Sql {
  const dd = Prisma.raw(d);
  const aa = Prisma.raw(a);
  return Prisma.sql`${dd}.created_at >= (
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM workforce_revisions w
                       WHERE w.entity_type = 'assignment' AND w.entity_id = ${aa}.id)
        THEN 'infinity'::timestamptz
      WHEN lt.revision IS NOT NULL AND lt.program_id IS DISTINCT FROM ${aa}.program_id
        THEN 'infinity'::timestamptz
      WHEN EXISTS (SELECT 1 FROM workforce_revisions w
                   WHERE w.entity_type = 'assignment' AND w.entity_id = ${aa}.id
                     AND w.revision > coalesce(lt.revision, 0)
                     AND w.program_id IS DISTINCT FROM ${aa}.program_id)
        THEN 'infinity'::timestamptz
      WHEN lt.revision IS NULL THEN '-infinity'::timestamptz
      ELSE lt.recorded_at
    END
    FROM (SELECT 1) one LEFT JOIN LATERAL (
      SELECT tw.revision, tw.program_id, tw.recorded_at FROM workforce_revisions tw
      WHERE tw.entity_type = 'assignment' AND tw.entity_id = ${aa}.id
        AND tw.change_kind = 'transferred'
      ORDER BY tw.revision DESC LIMIT 1) lt ON TRUE)`;
}

/**
 * SQL: coverage `c` reaches document `d` (alias of `workforce_documents`) whose category is
 * `cat` (alias of `document_categories`), for a caller whose organization-wide restricted
 * reading is `restricted`. Age protection is checked separately ({@link documentVisibleSql}).
 *
 * - Restricted category: `c` organization-wide AND `documents.read_restricted`
 *   organization-wide (P23; never through PROGRAM or ASSIGNED_PEOPLE).
 * - Organization-wide `c`: every non-restricted document.
 * - Unit scopes: an assignment-linked document through its assignment's coverage (the
 *   assignment is current or upcoming and covered; transfer protection applies); a
 *   person-level document only when its category is `programVisible` and the Person is
 *   covered. A multi-assignment Person's documents linked to other programs stay hidden.
 */
export function documentReachSql(
  c: Coverage,
  restricted: boolean,
  d: string,
  cat: string,
  today: string,
): Prisma.Sql {
  const dd = Prisma.raw(d);
  const cc = Prisma.raw(cat);
  const restrictedOk = c.org && restricted ? Prisma.sql`TRUE` : Prisma.sql`FALSE`;
  if (c.org) return Prisma.sql`(NOT ${cc}.restricted OR ${restrictedOk})`;
  if (!reaches(c)) return Prisma.sql`FALSE`;
  return Prisma.sql`(NOT ${cc}.restricted AND (
    (${dd}.assignment_id IS NULL AND ${cc}.program_visible
      AND ${personCoveredSql(c, Prisma.sql`${dd}.person_id`, today)})
    OR (${dd}.assignment_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM assignments da WHERE da.id = ${dd}.assignment_id
        AND ${assignmentCoveredSql(c, 'da', today)} AND ${afterTransferSql(d, 'da')}))))`;
}

/** SQL: the document is visible to a reader: reached by `read`, and age protection holds. */
export function documentVisibleSql(
  access: DocumentAccess,
  d: string,
  cat: string,
  today: string,
): Prisma.Sql {
  if (!reaches(access.read)) return Prisma.sql`FALSE`;
  return Prisma.sql`(${documentReachSql(access.read, access.restricted, d, cat, today)}
    AND ${minorOkSql(access.minors, Prisma.sql`${Prisma.raw(d)}.person_id`, today)})`;
}
