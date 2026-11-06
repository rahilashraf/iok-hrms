import type { Assignment, Engagement, PersonAssignmentSummary, RecordStatus } from '@iok/contracts';
import { personDisplayName } from '@iok/contracts';
import { effectivePhase, type EffectivePhase, fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * Explicit, tier-1 projections of engagements and assignments, shared by the people and work
 * services. Each loader is one SQL statement (no per-row round trips). Phases are derived from
 * the organization's date `today`; a CANCELLED record has no phase.
 */

export function phaseOf(
  status: 'ACTIVE' | 'CANCELLED',
  startDate: string,
  endDate: string | null,
  today: string,
): EffectivePhase | null {
  return status === 'CANCELLED' ? null : effectivePhase(startDate, endDate, today);
}

export interface AssignmentRow {
  id: string;
  engagement_id: string;
  person_id: string;
  kind: 'REGULAR' | 'SUPPLY_POOL';
  position_id: string;
  program_id: string;
  work_location_id: string | null;
  start_date: Date;
  end_date: Date | null;
  end_reason_category: Assignment['endReasonCategory'];
  duplicate_justification: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  created_at: Date;
  updated_at: Date;
  version: number;
  legal_given_names: string;
  legal_family_name: string | null;
  preferred_name: string | null;
  program_name: string;
  program_status: RecordStatus;
  position_title: string;
  position_status: RecordStatus;
  location_name: string | null;
  location_status: RecordStatus | null;
}

/** The SELECT list and joins of {@link AssignmentRow}; `a` is the assignments alias. */
export const ASSIGNMENT_SELECT = Prisma.sql`
  a.id, a.engagement_id, a.person_id, a.kind, a.position_id, a.program_id, a.work_location_id,
  a.start_date, a.end_date, a.end_reason_category, a.duplicate_justification, a.status,
  a.created_at, a.updated_at, a.version,
  p.legal_given_names, p.legal_family_name, p.preferred_name,
  pr.name::text AS program_name, pr.status AS program_status,
  po.title::text AS position_title, po.status AS position_status,
  wl.name::text AS location_name, wl.status AS location_status`;

export const ASSIGNMENT_FROM = Prisma.sql`
  assignments a
  JOIN persons p ON p.id = a.person_id
  JOIN programs pr ON pr.id = a.program_id
  JOIN positions po ON po.id = a.position_id
  LEFT JOIN work_locations wl ON wl.id = a.work_location_id`;

export function toAssignment(row: AssignmentRow, today: string): Assignment {
  const start = fromDbDate(row.start_date);
  const end = row.end_date ? fromDbDate(row.end_date) : null;
  return {
    id: row.id,
    engagementId: row.engagement_id,
    person: {
      id: row.person_id,
      displayName: personDisplayName({
        legalGivenNames: row.legal_given_names,
        legalFamilyName: row.legal_family_name,
        preferredName: row.preferred_name,
      }),
    },
    kind: row.kind,
    program: { id: row.program_id, name: row.program_name, status: row.program_status },
    position: { id: row.position_id, title: row.position_title, status: row.position_status },
    workLocation:
      row.work_location_id && row.location_name && row.location_status
        ? { id: row.work_location_id, name: row.location_name, status: row.location_status }
        : null,
    startDate: start,
    endDate: end,
    phase: phaseOf(row.status, start, end, today),
    status: row.status,
    endReasonCategory: row.end_reason_category,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version,
  };
}

/** Assignments matching `where` (an SQL condition over alias `a`), oldest start first. */
export async function loadAssignments(
  reader: Reader,
  where: Prisma.Sql,
  today: string,
): Promise<Assignment[]> {
  const rows = await reader.$queryRaw<AssignmentRow[]>`
    SELECT ${ASSIGNMENT_SELECT} FROM ${ASSIGNMENT_FROM}
    WHERE ${where} ORDER BY a.start_date, a.created_at, a.id`;
  return rows.map((r) => toAssignment(r, today));
}

export interface EngagementRow {
  id: string;
  person_id: string;
  kind: Engagement['kind'];
  legal_employer_id: string | null;
  legal_name: string | null;
  employment_category: Engagement['employmentCategory'];
  start_date: Date;
  end_date: Date | null;
  end_reason_category: Engagement['endReasonCategory'];
  concurrent_justification: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  created_at: Date;
  updated_at: Date;
  version: number;
}

/**
 * Engagements matching `where` (an SQL condition over alias `e`) with their assignments
 * (cancelled ones only when `includeCancelled`), newest start first.
 *
 * `narrow` (Batch 2.8, unit scopes): an SQL condition over assignment alias `a`. Only matching
 * assignments are returned, and an engagement with none is omitted entirely, so a program
 * manager sees a shared engagement only through their own program's assignments
 * (ARCHITECTURE §8.3). `null` means no narrowing (organization-wide readers).
 */
export async function loadEngagements(
  reader: Reader,
  where: Prisma.Sql,
  today: string,
  includeCancelled: boolean,
  narrow: Prisma.Sql | null = null,
): Promise<Engagement[]> {
  const narrowed =
    narrow === null
      ? Prisma.empty
      : Prisma.sql`AND EXISTS (SELECT 1 FROM assignments a WHERE a.engagement_id = e.id AND ${narrow})`;
  const rows = await reader.$queryRaw<EngagementRow[]>`
    SELECT e.id, e.person_id, e.kind, e.legal_employer_id, le.legal_name::text AS legal_name,
           e.employment_category, e.start_date, e.end_date, e.end_reason_category,
           e.concurrent_justification, e.status, e.created_at, e.updated_at, e.version
    FROM engagements e LEFT JOIN legal_employers le ON le.id = e.legal_employer_id
    WHERE ${where} ${includeCancelled ? Prisma.empty : Prisma.sql`AND e.status = 'ACTIVE'`}
      ${narrowed}
    ORDER BY e.start_date DESC, e.created_at DESC, e.id`;
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const assignments = await loadAssignments(
    reader,
    Prisma.sql`a.engagement_id = ANY(${ids}::uuid[]) ${
      includeCancelled ? Prisma.empty : Prisma.sql`AND a.status = 'ACTIVE'`
    } ${narrow === null ? Prisma.empty : Prisma.sql`AND ${narrow}`}`,
    today,
  );
  return rows.map((row) =>
    toEngagement(
      row,
      assignments.filter((a) => a.engagementId === row.id),
      today,
    ),
  );
}

export function toEngagement(
  row: EngagementRow,
  assignments: Assignment[],
  today: string,
): Engagement {
  const start = fromDbDate(row.start_date);
  const end = row.end_date ? fromDbDate(row.end_date) : null;
  return {
    id: row.id,
    personId: row.person_id,
    kind: row.kind,
    legalEmployer:
      row.legal_employer_id && row.legal_name
        ? { id: row.legal_employer_id, legalName: row.legal_name }
        : null,
    employmentCategory: row.employment_category,
    startDate: start,
    endDate: end,
    phase: phaseOf(row.status, start, end, today),
    status: row.status,
    endReasonCategory: row.end_reason_category,
    assignments,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version,
  };
}

/** SQL: a non-cancelled record (alias) that is current or upcoming on `today`. */
export function openOnSql(alias: Prisma.Sql, today: string): Prisma.Sql {
  return Prisma.sql`${alias}.status = 'ACTIVE' AND (${alias}.end_date IS NULL OR ${alias}.end_date >= ${today}::date)`;
}

/**
 * Directory summaries: each listed Person's current and upcoming assignments (at most
 * {@link SUMMARY_LIMIT} per Person), in one statement for the whole page.
 */
export const SUMMARY_LIMIT = 20;

export async function assignmentSummaries(
  reader: Reader,
  personIds: readonly string[],
  today: string,
  /** Batch 2.8: only assignments matching this condition over alias `a` (covered only). */
  narrow: Prisma.Sql | null = null,
): Promise<Map<string, PersonAssignmentSummary[]>> {
  const result = new Map<string, PersonAssignmentSummary[]>();
  if (personIds.length === 0) return result;
  const rows = await reader.$queryRaw<
    {
      person_id: string;
      id: string;
      program_id: string;
      program_name: string;
      position_id: string;
      position_title: string;
      start_date: Date;
      end_date: Date | null;
    }[]
  >`
    SELECT x.* FROM (
      SELECT a.person_id, a.id, a.program_id, pr.name::text AS program_name, a.position_id,
             po.title::text AS position_title, a.start_date, a.end_date,
             row_number() OVER (PARTITION BY a.person_id ORDER BY a.start_date, a.id) AS n
      FROM assignments a
      JOIN programs pr ON pr.id = a.program_id
      JOIN positions po ON po.id = a.position_id
      WHERE a.person_id = ANY(${[...personIds]}::uuid[]) AND ${openOnSql(Prisma.raw('a'), today)}
        ${narrow === null ? Prisma.empty : Prisma.sql`AND ${narrow}`}
    ) x WHERE x.n <= ${SUMMARY_LIMIT}
    ORDER BY x.person_id, x.n`;
  for (const r of rows) {
    const list = result.get(r.person_id) ?? [];
    const start = fromDbDate(r.start_date);
    list.push({
      id: r.id,
      program: { id: r.program_id, name: r.program_name },
      position: { id: r.position_id, title: r.position_title },
      phase: effectivePhase(start, r.end_date ? fromDbDate(r.end_date) : null, today),
    });
    result.set(r.person_id, list);
  }
  return result;
}
