import type { MySupervisor, ProgramOversight, SupervisionRelationship } from '@iok/contracts';
import { personDisplayName } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type Coverage, minorOkSql, personVisibleSql } from './scope-coverage.js';
import { phaseOf } from './work-projection.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * Explicit, tier-1 projections of supervision relationships and program oversight (Phase 2,
 * Batch 2.7), shared by the supervision, work and self services. Each loader is one SQL
 * statement. Names only: no contact, protected or access data.
 *
 * Age protection: a Person hidden from the caller (age-protected, and `workforce.read_minors`
 * does not cover them) is never named. A relationship involving such a Person is omitted
 * entirely, never shown with a blank name. The {@link MinorFilter} decides, per Person.
 */

/** SQL: may this Person (an SQL id expression) be named to the caller (age protection)? */
export type MinorFilter = (personId: Prisma.Sql) => Prisma.Sql;

/** Everyone may be named (own data, or the transaction's own reload after a change). */
export const REVEAL_ALL: MinorFilter = () => Prisma.sql`TRUE`;

/** Named when not age-protected, or when `workforce.read_minors` covers them (Batch 2.8). */
export function minorFilter(minors: Coverage, today: string): MinorFilter {
  return (personId) => minorOkSql(minors, personId, today);
}

/**
 * Batch 2.8 review R7: who a reader may NAME in a supervision or oversight projection.
 *
 * - Organization-wide `workforce.read`: anyone not hidden by age protection (unchanged).
 * - Unit scopes (PROGRAM, ASSIGNED_PEOPLE): only a Person their `workforce.read` covers (and,
 *   when age-protected, `workforce.read_minors` covers), or the reader's own linked Person.
 *   Supervising an assignment the reader can see does not make the supervisor visible.
 *
 * SELF grants are never used here (`read` and `readMinors` come from non-SELF grants); the
 * own-Person clause only lets a reader see relationships that name themselves.
 */
export function nameFilter(
  read: Coverage,
  readMinors: Coverage,
  userId: string,
  today: string,
): MinorFilter {
  if (read.org) return minorFilter(readMinors, today);
  return (personId) => Prisma.sql`(${personVisibleSql(read, readMinors, personId, today)}
    OR ${personId} = (SELECT u.person_id FROM users u WHERE u.id = ${userId}::uuid))`;
}

/**
 * Batch 2.8 review R1: SQL over a supervision row `rAlias` and its assignment `aAlias` (for unit
 * scopes): FALSE for assignment supervision that has ended (before `today`) on or before the
 * date of the assignment's most recent transfer into its current program. A relationship
 * ending on the transfer date is therefore still listed on that date, and hidden from the
 * following organization-local day (L2, approved 2026-11-06).
 *
 * The cutoff is the organization-local date of the latest `transferred` revision of the
 * assignment (written in the same transaction as every program change; append-only). It is
 * only trusted when that transfer went into the current program and every later revision (or
 * every revision, without a transfer) records the current program; otherwise (no revision, or
 * a program change outside the history) every ended relationship is hidden (fail closed). No
 * transfer: nothing hidden. Current and upcoming relationships are always kept.
 */
export function keptAfterTransferSql(rAlias: string, aAlias: string, today: string): Prisma.Sql {
  const r = Prisma.raw(rAlias);
  const a = Prisma.raw(aAlias);
  // The latest transfer revision (by revision number), if any.
  const latestTransfer = Prisma.sql`(SELECT tw.revision, tw.program_id, tw.recorded_at
      FROM workforce_revisions tw
      WHERE tw.entity_type = 'assignment' AND tw.entity_id = ${a}.id
        AND tw.change_kind = 'transferred'
      ORDER BY tw.revision DESC LIMIT 1)`;
  return Prisma.sql`(${r}.assignment_id IS NULL OR ${r}.end_date IS NULL
    OR ${r}.end_date >= ${today}::date
    -- L2 (approved 2026-11-06): strictly after the transfer date. A relationship ending ON the
    -- transfer date stays visible on that date (the end date is inclusive; kept by the
    -- "ends on or after today" clause above) and is hidden from the following day.
    OR ${r}.end_date > (
      SELECT CASE
        -- No revision at all: the history cannot support a cutoff.
        WHEN NOT EXISTS (SELECT 1 FROM workforce_revisions w
                         WHERE w.entity_type = 'assignment' AND w.entity_id = ${a}.id)
          THEN 'infinity'::date
        -- The latest transfer must be INTO the current program, and every revision after it
        -- (or every revision, without a transfer) must record the current program; otherwise
        -- the program changed outside the recorded history.
        WHEN lt.revision IS NOT NULL AND lt.program_id IS DISTINCT FROM ${a}.program_id
          THEN 'infinity'::date
        WHEN EXISTS (SELECT 1 FROM workforce_revisions w
                     WHERE w.entity_type = 'assignment' AND w.entity_id = ${a}.id
                       AND w.revision > coalesce(lt.revision, 0)
                       AND w.program_id IS DISTINCT FROM ${a}.program_id)
          THEN 'infinity'::date
        WHEN lt.revision IS NULL THEN '-infinity'::date
        ELSE (lt.recorded_at AT TIME ZONE coalesce(
                (SELECT og.timezone FROM organizations og LIMIT 1), 'America/Toronto'))::date
      END
      FROM (SELECT 1) one LEFT JOIN LATERAL ${latestTransfer} lt ON TRUE))`;
}

/** SQL: the Person `alias` is age-protected on `today` (its details joined inline). */
export function personProtectedSql(personId: Prisma.Sql, today: string): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM persons pp LEFT JOIN person_protected_details pd ON pd.person_id = pp.id
    WHERE pp.id = ${personId}
      AND person_age_protected(pp.age_category, pd.date_of_birth, ${today}::date))`;
}

/** SQL: a supervision or oversight row (alias) in effect on `today` (started, not ended). */
export function inEffectSql(alias: Prisma.Sql, today: string): Prisma.Sql {
  return Prisma.sql`${alias}.status = 'ACTIVE' AND ${alias}.start_date <= ${today}::date
    AND (${alias}.end_date IS NULL OR ${alias}.end_date >= ${today}::date)`;
}

interface SupervisionRow {
  id: string;
  supervisor_person_id: string;
  assignment_id: string | null;
  supervisee_person_id: string;
  kind: 'PRIMARY' | 'SECONDARY';
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
  created_at: Date;
  updated_at: Date;
  version: number;
  s_given: string;
  s_family: string | null;
  s_preferred: string | null;
  t_given: string;
  t_family: string | null;
  t_preferred: string | null;
  program_id: string | null;
  program_name: string | null;
  position_id: string | null;
  position_title: string | null;
}

/**
 * The SELECT/FROM of a supervision row `r`: supervisor `sp`, the supervisee `tp` (the general
 * supervisee, or the holder of the supervised assignment `sa`), and the assignment's program
 * and position.
 */
const SUPERVISION_FROM = Prisma.sql`
  supervision_relationships r
  JOIN persons sp ON sp.id = r.supervisor_person_id
  LEFT JOIN assignments sa ON sa.id = r.assignment_id
  JOIN persons tp ON tp.id = coalesce(r.supervisee_person_id, sa.person_id)
  LEFT JOIN programs spr ON spr.id = sa.program_id
  LEFT JOIN positions spo ON spo.id = sa.position_id`;

const SUPERVISION_SELECT = Prisma.sql`
  r.id, r.supervisor_person_id, r.assignment_id, tp.id AS supervisee_person_id, r.kind,
  r.start_date, r.end_date, r.status, r.created_at, r.updated_at, r.version,
  sp.legal_given_names AS s_given, sp.legal_family_name AS s_family,
  sp.preferred_name AS s_preferred,
  tp.legal_given_names AS t_given, tp.legal_family_name AS t_family,
  tp.preferred_name AS t_preferred,
  sa.program_id, spr.name::text AS program_name, sa.position_id,
  spo.title::text AS position_title`;

/** SQL over alias `r` (with `sp` and `tp` joined): neither party is hidden from the caller. */
export function supervisionVisibleSql(minors: MinorFilter): Prisma.Sql {
  return Prisma.sql`${minors(Prisma.raw('sp.id'))} AND ${minors(Prisma.raw('tp.id'))}`;
}

/** Supervision relationships matching `where` (over `r`, `sp`, `tp`, `sa`), newest first. */
export async function loadSupervision(
  reader: Reader,
  where: Prisma.Sql,
  today: string,
  minors: MinorFilter,
): Promise<SupervisionRelationship[]> {
  const rows = await reader.$queryRaw<SupervisionRow[]>`
    SELECT ${SUPERVISION_SELECT} FROM ${SUPERVISION_FROM}
    WHERE (${where}) AND ${supervisionVisibleSql(minors)}
    ORDER BY r.start_date DESC, r.created_at DESC, r.id`;
  return rows.map((row) => toSupervision(row, today));
}

function toSupervision(row: SupervisionRow, today: string): SupervisionRelationship {
  const start = fromDbDate(row.start_date);
  const end = row.end_date ? fromDbDate(row.end_date) : null;
  return {
    id: row.id,
    type: row.assignment_id ? 'assignment' : 'person',
    supervisor: {
      personId: row.supervisor_person_id,
      displayName: personDisplayName({
        legalGivenNames: row.s_given,
        legalFamilyName: row.s_family,
        preferredName: row.s_preferred,
      }),
    },
    supervisee: {
      personId: row.supervisee_person_id,
      displayName: personDisplayName({
        legalGivenNames: row.t_given,
        legalFamilyName: row.t_family,
        preferredName: row.t_preferred,
      }),
    },
    assignment:
      row.assignment_id && row.program_id && row.position_id
        ? {
            id: row.assignment_id,
            program: { id: row.program_id, name: row.program_name ?? '' },
            position: { id: row.position_id, title: row.position_title ?? '' },
          }
        : null,
    kind: row.kind,
    startDate: start,
    endDate: end,
    phase: phaseOf(row.status, start, end, today),
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version,
  };
}

/**
 * Each assignment's current PRIMARY assignment supervisor (for `primarySupervisor`). At most one
 * PRIMARY relationship is in effect per assignment and date (the service refuses overlaps); the
 * earliest-created is used defensively. Hidden supervisors are left out (null).
 */
export async function primarySupervisors(
  reader: Reader,
  assignmentIds: readonly string[],
  today: string,
  minors: MinorFilter,
): Promise<Map<string, { personId: string; displayName: string }>> {
  const result = new Map<string, { personId: string; displayName: string }>();
  if (assignmentIds.length === 0) return result;
  const rows = await reader.$queryRaw<
    {
      assignment_id: string;
      person_id: string;
      legal_given_names: string;
      legal_family_name: string | null;
      preferred_name: string | null;
    }[]
  >`
    SELECT DISTINCT ON (r.assignment_id) r.assignment_id, sp.id AS person_id,
           sp.legal_given_names, sp.legal_family_name, sp.preferred_name
    FROM supervision_relationships r JOIN persons sp ON sp.id = r.supervisor_person_id
    WHERE r.assignment_id = ANY(${[...assignmentIds]}::uuid[]) AND r.kind = 'PRIMARY'
      AND ${inEffectSql(Prisma.raw('r'), today)} AND ${minors(Prisma.raw('sp.id'))}
    ORDER BY r.assignment_id, r.created_at, r.id`;
  for (const row of rows) {
    result.set(row.assignment_id, {
      personId: row.person_id,
      displayName: personDisplayName({
        legalGivenNames: row.legal_given_names,
        legalFamilyName: row.legal_family_name,
        preferredName: row.preferred_name,
      }),
    });
  }
  return result;
}

/**
 * The current supervisors of a Person's assignments (`GET /me/assignments`): each assignment's
 * own, then the Person's general supervisors (the same for every assignment). Names only.
 */
export async function currentSupervisorsOf(
  reader: Reader,
  personId: string,
  assignmentIds: readonly string[],
  today: string,
  minors: MinorFilter,
): Promise<{ byAssignment: Map<string, MySupervisor[]>; general: MySupervisor[] }> {
  const rows = await reader.$queryRaw<
    {
      assignment_id: string | null;
      kind: 'PRIMARY' | 'SECONDARY';
      legal_given_names: string;
      legal_family_name: string | null;
      preferred_name: string | null;
    }[]
  >`
    SELECT r.assignment_id, r.kind, sp.legal_given_names, sp.legal_family_name, sp.preferred_name
    FROM supervision_relationships r JOIN persons sp ON sp.id = r.supervisor_person_id
    WHERE (r.supervisee_person_id = ${personId}::uuid
           OR r.assignment_id = ANY(${[...assignmentIds]}::uuid[]))
      AND ${inEffectSql(Prisma.raw('r'), today)} AND ${minors(Prisma.raw('sp.id'))}
    ORDER BY r.kind, r.start_date, r.id`;
  const byAssignment = new Map<string, MySupervisor[]>();
  const general: MySupervisor[] = [];
  for (const row of rows) {
    const displayName = personDisplayName({
      legalGivenNames: row.legal_given_names,
      legalFamilyName: row.legal_family_name,
      preferredName: row.preferred_name,
    });
    if (row.assignment_id === null) {
      general.push({ displayName, kind: row.kind, scope: 'general' });
    } else {
      const list = byAssignment.get(row.assignment_id) ?? [];
      list.push({ displayName, kind: row.kind, scope: 'assignment' });
      byAssignment.set(row.assignment_id, list);
    }
  }
  return { byAssignment, general };
}

/**
 * SQL: the assignment `a` is currently supervised by Person `supervisorId` (the assignment
 * itself, or its holder generally). Null supervisor (no linked Person): matches nothing.
 */
export function assignmentSupervisedBySql(supervisorId: string | null, today: string): Prisma.Sql {
  if (supervisorId === null) return Prisma.sql`FALSE`;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM supervision_relationships sr
    WHERE sr.supervisor_person_id = ${supervisorId}::uuid
      AND (sr.assignment_id = a.id OR sr.supervisee_person_id = a.person_id)
      AND ${inEffectSql(Prisma.raw('sr'), today)})`;
}

/**
 * SQL: the Person `p` is currently supervised by `supervisorId`, generally or through one of
 * their current or upcoming assignments.
 */
export function personSupervisedBySql(supervisorId: string | null, today: string): Prisma.Sql {
  if (supervisorId === null) return Prisma.sql`FALSE`;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM supervision_relationships sr
    LEFT JOIN assignments sra ON sra.id = sr.assignment_id
    WHERE sr.supervisor_person_id = ${supervisorId}::uuid
      AND (sr.supervisee_person_id = p.id
           OR (sra.person_id = p.id AND sra.status = 'ACTIVE'
               AND (sra.end_date IS NULL OR sra.end_date >= ${today}::date)))
      AND ${inEffectSql(Prisma.raw('sr'), today)})`;
}

interface OversightRow {
  id: string;
  program_id: string;
  program_name: string;
  person_id: string;
  legal_given_names: string;
  legal_family_name: string | null;
  preferred_name: string | null;
  role: 'COORDINATOR' | 'SUPERVISOR';
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
  created_at: Date;
  updated_at: Date;
  version: number;
  has_program_grant: boolean | null;
}

/** Oversight designations matching `where` (over `o`, `op`), newest first; hidden omitted. */
export async function loadOversight(
  reader: Reader,
  where: Prisma.Sql,
  today: string,
  minors: MinorFilter,
  /** When set (`grants.read` holders): add `hasProgramGrant`, evaluated at this instant. */
  grantHintAt: Date | null = null,
): Promise<ProgramOversight[]> {
  const rows = await reader.$queryRaw<OversightRow[]>`
    SELECT o.id, o.program_id, pr.name::text AS program_name, o.person_id,
           op.legal_given_names, op.legal_family_name, op.preferred_name, o.role,
           o.start_date, o.end_date, o.status, o.created_at, o.updated_at, o.version,
           ${
             grantHintAt === null
               ? Prisma.sql`NULL::boolean`
               : Prisma.sql`EXISTS (SELECT 1 FROM users u JOIN user_role_grants g ON g.user_id = u.id
                   WHERE u.person_id = o.person_id AND g.scope_type = 'PROGRAM'
                     AND g.scope_id = o.program_id AND g.revoked_at IS NULL
                     AND g.valid_from <= ${grantHintAt}::timestamptz
                     AND (g.valid_until IS NULL OR g.valid_until > ${grantHintAt}::timestamptz))`
           } AS has_program_grant
    FROM program_oversight o
    JOIN programs pr ON pr.id = o.program_id
    JOIN persons op ON op.id = o.person_id
    WHERE (${where}) AND ${minors(Prisma.raw('op.id'))}
    ORDER BY o.start_date DESC, o.created_at DESC, o.id`;
  return rows.map((row) => {
    const start = fromDbDate(row.start_date);
    const end = row.end_date ? fromDbDate(row.end_date) : null;
    return {
      id: row.id,
      program: { id: row.program_id, name: row.program_name },
      person: {
        id: row.person_id,
        displayName: personDisplayName({
          legalGivenNames: row.legal_given_names,
          legalFamilyName: row.legal_family_name,
          preferredName: row.preferred_name,
        }),
      },
      role: row.role,
      startDate: start,
      endDate: end,
      phase: phaseOf(row.status, start, end, today),
      status: row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      version: row.version,
      ...(row.has_program_grant === null ? {} : { hasProgramGrant: row.has_program_grant }),
    };
  });
}
