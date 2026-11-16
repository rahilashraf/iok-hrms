import { Injectable } from '@nestjs/common';
import {
  type ActivateEligibilityRequest,
  type ActivationCounts,
  type ClassificationReport,
  type ClassifyRequirementRequest,
  type EligibilityRequirement,
  eligibilityRequirementSchema,
  ISSUE_DATE_LIST_LIMIT,
  type SchedulingEligibility,
  type UnknownIssueDates,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { coverageFor, nonSelf } from '../workforce/scope-coverage.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const NOT_FOUND_REQUIREMENT = 'No eligibility requirement with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';

/**
 * Whether the Person of duty `d` (columns `person_id`, `local_date`, `end_date`) meets
 * requirement `r` (column `qualification_type_id`): an active qualification of the type whose
 * latest verification decision is VERIFIED, which was issued on or before the duty's start
 * local date and has not expired by its end local date. The SQL form of the scheduling
 * evaluation in `eligibility.ts` (R3.3; PP-L4, Owner rule 2026-11-12: a qualification issued
 * after the duty's start date never satisfies the requirement; an unknown issue date is not
 * "later").
 */
const MET_SQL = Prisma.sql`EXISTS (
  SELECT 1 FROM person_qualifications q
  WHERE q.person_id = d.person_id AND q.qualification_type_id = r.qualification_type_id
    AND q.status = 'ACTIVE'
    AND (q.expires_on IS NULL OR q.expires_on >= d.end_date)
    AND (q.issued_on IS NULL OR q.issued_on <= d.local_date)
    AND (SELECT v.decision FROM qualification_verifications v
         WHERE v.qualification_id = q.id AND v.qualification_version = q.version
         ORDER BY v.decided_at DESC, v.id DESC LIMIT 1) = 'VERIFIED')`;

/** A requirement `r` applies to duty `d` (program, position, engagement kind, dates). */
const APPLIES_SQL = Prisma.sql`(r.program_id IS NULL OR r.program_id = d.program_id)
  AND (r.position_id IS NULL OR r.position_id = d.position_id)
  AND (r.engagement_kind IS NULL OR r.engagement_kind = d.engagement_kind)
  AND d.local_date >= r.start_date AND d.local_date <= coalesce(r.end_date, 'infinity'::date)`;

/** Future live duties, working copy (`WORKING`) or published (`PUBLISHED`), as `d`. */
function futureDutiesSql(state: 'WORKING' | 'PUBLISHED', now: Date): Prisma.Sql {
  return state === 'WORKING'
    ? Prisma.sql`(SELECT o.id, o.person_id, o.program_id, o.position_id, o.local_date,
                    (o.local_date + o.end_day_offset) AS end_date, e.kind AS engagement_kind
                  FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
                  JOIN engagements e ON e.id = a.engagement_id
                  WHERE o.status <> 'CANCELLED' AND o.start_at > ${now}::timestamptz)`
    : Prisma.sql`(SELECT o.id, o.person_id, rv.program_id, rv.position_id, rv.local_date,
                    (rv.local_date + rv.end_day_offset) AS end_date, e.kind AS engagement_kind
                  FROM shift_occurrences o
                  JOIN shift_occurrence_revisions rv
                    ON rv.occurrence_id = o.id AND rv.revision = o.published_revision
                  JOIN assignments a ON a.id = o.assignment_id
                  JOIN engagements e ON e.id = a.engagement_id
                  WHERE o.published_live AND o.published_start_at > ${now}::timestamptz)`;
}

/**
 * Batch 3.4A: classification of eligibility requirements, the preflight report and the
 * one-way activation of eligibility enforcement for scheduling (refinement R11; Decisions S34,
 * S43; API-CONTRACTS §10.1).
 *
 * - **Classify** (`POST /organization/eligibility-requirements/:id/classify`): the only way to
 *   change `enforcement`. `UNCLASSIFIED` → `BLOCKING` and `ADVISORY` → `BLOCKING` need
 *   `organization.manage`; `BLOCKING` → `ADVISORY` (S43) and `UNCLASSIFIED` → `ADVISORY` (R-1,
 *   Owner decision 2026-11-12) need the Owner-only `organization.manage_safeguarding`.
 *   Audited with old → new and the reason.
 * - **Report** (read-only): per requirement, counts only (no names).
 * - **Activate** (`organization.manage_safeguarding`): refused while any requirement is
 *   unclassified (`409 CLASSIFICATION_INCOMPLETE`) or when the echoed blocked-duty counts
 *   differ from the current ones (`409 ACTIVATION_COUNTS_CHANGED`, with the current counts).
 *   Runs under the **exclusive** access lock, so no publication or schedule write is in
 *   flight; one-way (database trigger).
 */
@Injectable()
export class EligibilityEnforcementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  private async today(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return localDate(this.clock.now(), rows[0]?.tz ?? 'America/Toronto');
  }

  // -------------------------------------------------------------------------
  // Classification
  // -------------------------------------------------------------------------

  classify(
    auth: AuthContext,
    id: string,
    input: ClassifyRequirementRequest,
  ): Promise<EligibilityRequirement> {
    return this.mutations.run(
      auth,
      // Security review M2: the route permission is re-read under the lock.
      ['organization.manage'],
      async (tx, grants) => {
        const rows = await tx.$queryRaw<{ enforcement: string; version: number }[]>`
          SELECT enforcement::text AS enforcement, version FROM eligibility_requirements
          WHERE id = ${id}::uuid FOR UPDATE`;
        const row = rows[0];
        if (!row) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_REQUIREMENT);
        if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        if (row.enforcement === input.enforcement) {
          throw new AccessRefusal(
            'CONFLICT',
            `The requirement is already ${input.enforcement.toLowerCase()}.`,
          );
        }
        // S43 / P34A-15 / R-1 (Owner decision 2026-11-12): anything that ends up ADVISORY from
        // a mandatory state is Owner-only. BLOCKING -> ADVISORY is a downgrade; UNCLASSIFIED ->
        // ADVISORY would otherwise let a delegate weaken an unclassified (blocking once active)
        // requirement and then end it as ADVISORY. UNCLASSIFIED -> BLOCKING stays delegable.
        // Re-checked here, against the grants re-read under the exclusive lock.
        if (
          input.enforcement === 'ADVISORY' &&
          (row.enforcement === 'BLOCKING' || row.enforcement === 'UNCLASSIFIED')
        ) {
          const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
            'organization.manage_safeguarding',
          ] as const);
          if (!cov['organization.manage_safeguarding'].org) {
            const fromBlocking = row.enforcement === 'BLOCKING';
            throw new AccessRefusal(
              'FORBIDDEN',
              fromBlocking
                ? 'Only the Owner can downgrade a blocking safeguarding requirement.'
                : 'Only the Owner can classify an unclassified safeguarding requirement as advisory.',
              {
                action: 'access.denied',
                subject: { type: 'eligibility_requirement', id },
                details: {
                  required: ['organization.manage_safeguarding'],
                  where: fromBlocking
                    ? 'eligibility:downgrade'
                    : 'eligibility:unclassified_advisory',
                },
              },
            );
          }
        }
        await tx.$executeRaw`
          UPDATE eligibility_requirements
          SET enforcement = ${input.enforcement}::requirement_enforcement,
              version = version + 1, updated_by_id = ${auth.user.id}::uuid,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ${id}::uuid`;
        await this.audit.record(
          {
            action: 'organization.eligibility_requirement.classified',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'eligibility_requirement', id },
            reason: input.reason,
            details: { from: row.enforcement, to: input.enforcement },
          },
          tx,
        );
        const updated = await tx.eligibilityRequirement.findUniqueOrThrow({
          where: { id },
          include: {
            qualificationType: { select: { id: true, name: true, status: true } },
            program: { select: { id: true, name: true } },
            position: { select: { id: true, title: true } },
          },
        });
        const today = await this.today(tx);
        const start = fromDbDate(updated.startDate);
        const end = updated.endDate ? fromDbDate(updated.endDate) : null;
        return eligibilityRequirementSchema.parse({
          id: updated.id,
          qualificationType: updated.qualificationType,
          program: updated.program,
          position: updated.position,
          engagementKind: updated.engagementKind,
          startDate: start,
          endDate: end,
          phase: start > today ? 'UPCOMING' : end !== null && end < today ? 'ENDED' : 'CURRENT',
          enforcement: updated.enforcement,
          note: updated.note,
          version: updated.version,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        });
      },
      // Exclusive (rare): a classification never interleaves with a publication, which
      // evaluates under the shared lock, so each publication sees one consistent rule set.
      { lock: 'exclusive' },
    );
  }

  // -------------------------------------------------------------------------
  // Report and state
  // -------------------------------------------------------------------------

  async report(auth: AuthContext): Promise<ClassificationReport> {
    const now = this.clock.now();
    const today = await this.today(this.prisma);
    const grants = await this.authz.grantsFor(auth);
    const cov = await coverageFor(this.prisma, auth.user.id, nonSelf(grants), [
      'documents.read',
    ] as const);
    const withCounts = cov['documents.read'].org;
    const reqs = await this.prisma.$queryRaw<
      {
        id: string;
        type_id: string;
        type_name: string;
        program_id: string | null;
        position_id: string | null;
        engagement_kind: string | null;
        start_date: Date;
        end_date: Date | null;
        enforcement: 'UNCLASSIFIED' | 'BLOCKING' | 'ADVISORY';
        applicable: number;
        unmet_today: number;
        unmet_working: number;
        blocked_published: number;
      }[]
    >`
      SELECT r.id, t.id AS type_id, t.name::text AS type_name, r.program_id, r.position_id,
             r.engagement_kind::text AS engagement_kind, r.start_date, r.end_date,
             r.enforcement::text AS enforcement,
             (SELECT count(*)::int FROM (
                SELECT a.person_id, a.program_id, a.position_id, e.kind AS engagement_kind
                FROM assignments a JOIN engagements e ON e.id = a.engagement_id
                WHERE a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= ${today}::date)
                  AND (r.program_id IS NULL OR r.program_id = a.program_id)
                  AND (r.position_id IS NULL OR r.position_id = a.position_id)
                  AND (r.engagement_kind IS NULL OR r.engagement_kind = e.kind)
                  AND a.start_date <= coalesce(r.end_date, 'infinity'::date)
                  AND coalesce(a.end_date, 'infinity'::date) >= r.start_date) x) AS applicable,
             (SELECT count(*)::int FROM (
                SELECT a.person_id, ${today}::date AS local_date, ${today}::date AS end_date
                FROM assignments a JOIN engagements e ON e.id = a.engagement_id
                WHERE a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= ${today}::date)
                  AND (r.program_id IS NULL OR r.program_id = a.program_id)
                  AND (r.position_id IS NULL OR r.position_id = a.position_id)
                  AND (r.engagement_kind IS NULL OR r.engagement_kind = e.kind)
                  AND a.start_date <= coalesce(r.end_date, 'infinity'::date)
                  AND coalesce(a.end_date, 'infinity'::date) >= r.start_date) d
              WHERE NOT ${MET_SQL}) AS unmet_today,
             (SELECT count(*)::int FROM ${futureDutiesSql('WORKING', now)} d
              WHERE ${APPLIES_SQL} AND NOT ${MET_SQL}) AS unmet_working,
             (SELECT count(*)::int FROM ${futureDutiesSql('PUBLISHED', now)} d
              WHERE ${APPLIES_SQL} AND NOT ${MET_SQL}) AS blocked_published
      FROM eligibility_requirements r
      JOIN qualification_types t ON t.id = r.qualification_type_id
      WHERE r.end_date IS NULL OR r.end_date >= ${today}::date
      ORDER BY t.name, r.start_date, r.id`;
    const count = (n: number) => (withCounts ? n : null);
    return {
      asOf: today,
      unclassified: reqs.filter((r) => r.enforcement === 'UNCLASSIFIED').length,
      countsWithheld: !withCounts,
      issueDatesUnknown: withCounts
        ? (await EligibilityEnforcementService.unknownIssueDates(this.prisma, today, 1)).count
        : null,
      items: reqs.map((r) => ({
        requirementId: r.id,
        qualificationType: { id: r.type_id, name: r.type_name },
        programId: r.program_id,
        positionId: r.position_id,
        engagementKind: r.engagement_kind,
        startDate: fromDbDate(r.start_date),
        endDate: r.end_date ? fromDbDate(r.end_date) : null,
        enforcement: r.enforcement,
        applicableAssignments: count(r.applicable),
        unmetToday: count(r.unmet_today),
        unmetFutureDuties: count(r.unmet_working),
        blockedIfBlocking: count(r.blocked_published),
      })),
    };
  }

  /** Distinct future duties whose holder does not meet a BLOCKING (or unclassified) requirement. */
  private static async blockedCounts(reader: Reader, now: Date): Promise<ActivationCounts> {
    const count = async (state: 'WORKING' | 'PUBLISHED') => {
      const rows = await reader.$queryRaw<{ n: number }[]>`
        SELECT count(DISTINCT d.id)::int AS n FROM ${futureDutiesSql(state, now)} d
        JOIN eligibility_requirements r ON ${APPLIES_SQL}
        WHERE r.enforcement IN ('BLOCKING', 'UNCLASSIFIED') AND NOT ${MET_SQL}`;
      return rows[0]?.n ?? 0;
    };
    return {
      blockedPublishedDuties: await count('PUBLISHED'),
      blockedWorkingDuties: await count('WORKING'),
    };
  }

  private static async unclassified(reader: Reader, today: string): Promise<number> {
    const rows = await reader.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM eligibility_requirements
      WHERE enforcement = 'UNCLASSIFIED' AND (end_date IS NULL OR end_date >= ${today}::date)`;
    return rows[0]?.n ?? 0;
  }

  /**
   * Batch 3.8C (D-4, Owner decision; BATCH-3.8C-NOTES P38C-6): the qualification records with
   * no issue date that BLOCKING requirements rely on. A record is relevant when it is ACTIVE, of
   * a qualification type that an in-force BLOCKING requirement uses, and held by a Person with a
   * current or future ACTIVE assignment to which that requirement applies (the report's
   * "applicable" definition). Read-only: nothing is corrected automatically, and no issue date
   * becomes mandatory elsewhere. Ordered by type name, then qualification id.
   */
  private static async unknownIssueDates(
    reader: Reader,
    today: string,
    limit: number,
  ): Promise<UnknownIssueDates> {
    const rows = await reader.$queryRaw<
      {
        id: string;
        person_id: string;
        type_name: string;
        requirement_ids: string[];
        total: number;
      }[]
    >`
      WITH relevant AS (
        SELECT q.id, q.person_id, t.name::text AS type_name,
               array_agg(DISTINCT r.id ORDER BY r.id)::text[] AS requirement_ids
        FROM person_qualifications q
        JOIN qualification_types t ON t.id = q.qualification_type_id
        JOIN eligibility_requirements r
          ON r.qualification_type_id = q.qualification_type_id
         AND r.enforcement = 'BLOCKING'
         AND (r.end_date IS NULL OR r.end_date >= ${today}::date)
        WHERE q.status = 'ACTIVE' AND q.issued_on IS NULL
          AND EXISTS (
            SELECT 1 FROM assignments a JOIN engagements e ON e.id = a.engagement_id
            WHERE a.person_id = q.person_id AND a.status = 'ACTIVE'
              AND (a.end_date IS NULL OR a.end_date >= ${today}::date)
              AND (r.program_id IS NULL OR r.program_id = a.program_id)
              AND (r.position_id IS NULL OR r.position_id = a.position_id)
              AND (r.engagement_kind IS NULL OR r.engagement_kind = e.kind)
              AND a.start_date <= coalesce(r.end_date, 'infinity'::date)
              AND coalesce(a.end_date, 'infinity'::date) >= r.start_date)
        GROUP BY q.id, q.person_id, t.name)
      SELECT id, person_id, type_name, requirement_ids, (count(*) OVER ())::int AS total
      FROM relevant ORDER BY type_name, id LIMIT ${limit}`;
    const total = rows[0]?.total ?? 0;
    return {
      count: total,
      qualifications: rows.map((r) => ({
        qualificationId: r.id,
        personId: r.person_id,
        qualificationTypeName: r.type_name,
        requirementIds: r.requirement_ids,
      })),
    };
  }

  async state(auth: AuthContext): Promise<SchedulingEligibility> {
    const today = await this.today(this.prisma);
    const rows = await this.prisma.$queryRaw<{ active_at: Date | null; by: string | null }[]>`
      SELECT eligibility_enforcement_active_at AS active_at, eligibility_activated_by_id AS by
      FROM scheduling_settings`;
    const s = rows[0];
    const active = s?.active_at !== null && s?.active_at !== undefined;
    const grants = await this.authz.grantsFor(auth);
    const cov = await coverageFor(this.prisma, auth.user.id, nonSelf(grants), [
      'organization.read',
      'schedules.read',
      'organization.manage_safeguarding',
    ] as const);
    // Security review L5: SELF grants alone do not reach this (employees are not schedulers).
    const reaches = (c: { org: boolean; programs: readonly string[] }) =>
      c.org || c.programs.length > 0;
    if (!reaches(cov['organization.read']) && !reaches(cov['schedules.read'])) {
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
    return {
      state: active ? 'ACTIVE' : 'NOT_ACTIVE',
      unclassified: await EligibilityEnforcementService.unclassified(this.prisma, today),
      activatedAt: s?.active_at ? s.active_at.toISOString() : null,
      activatedById: active && cov['organization.read'].org ? (s?.by ?? null) : null,
      // Security review M4: the organization-wide counts (two full scans) only for the
      // authority who would activate; the preflight report serves everyone else.
      pendingCounts:
        !active && cov['organization.manage_safeguarding'].org
          ? await EligibilityEnforcementService.blockedCounts(this.prisma, this.clock.now())
          : null,
    };
  }

  // -------------------------------------------------------------------------
  // Activation (one-way)
  // -------------------------------------------------------------------------

  activate(auth: AuthContext, input: ActivateEligibilityRequest): Promise<SchedulingEligibility> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
          'organization.manage_safeguarding',
        ] as const);
        if (!cov['organization.manage_safeguarding'].org) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'Only the Owner can activate eligibility enforcement.',
            {
              action: 'access.denied',
              details: {
                required: ['organization.manage_safeguarding'],
                where: 'eligibility:activate',
              },
            },
          );
        }
        const settings = await tx.$queryRaw<{ active_at: Date | null; version: number }[]>`
          SELECT eligibility_enforcement_active_at AS active_at, version
          FROM scheduling_settings FOR UPDATE`;
        if (settings[0]?.active_at) {
          throw new AccessRefusal('CONFLICT', 'Eligibility enforcement is already active.');
        }
        const today = await this.today(tx);
        const now = this.clock.now();
        const counts = await EligibilityEnforcementService.blockedCounts(tx, now);
        const unclassified = await EligibilityEnforcementService.unclassified(tx, today);
        if (unclassified > 0) {
          throw new AppException('CLASSIFICATION_INCOMPLETE', {
            detail: `${unclassified} eligibility requirement(s) await classification. Classify every requirement first.`,
          });
        }
        // Batch 3.8C (D-4): without an issue date the issue-date rule (PP-L4) cannot apply, so a
        // record that a mandatory requirement relies on must be corrected first. Nothing is
        // changed here; the Owner (or a documents manager) records the dates, then activates.
        const unknown = await EligibilityEnforcementService.unknownIssueDates(
          tx,
          today,
          ISSUE_DATE_LIST_LIMIT,
        );
        if (unknown.count > 0) {
          throw new AppException('ISSUE_DATES_REQUIRED', {
            detail: `${unknown.count} qualification record(s) used by mandatory (BLOCKING) requirements have no issue date, so enforcement could not check that each was issued before the duty. Record the issue date on each listed qualification (the Person's profile, Qualifications), then review the counts and activate again. Nothing was changed.`,
            schedule: { unknownIssueDates: unknown },
          });
        }
        if (
          counts.blockedPublishedDuties !== input.expectedBlockedDuties.blockedPublishedDuties ||
          counts.blockedWorkingDuties !== input.expectedBlockedDuties.blockedWorkingDuties
        ) {
          throw new AppException('ACTIVATION_COUNTS_CHANGED', {
            detail:
              'The number of duties that enforcement would block has changed. Review the current counts and activate again.',
            schedule: { activationCounts: counts },
          });
        }
        const updated = await tx.$executeRaw`
          UPDATE scheduling_settings
          SET eligibility_enforcement_active_at = ${now}::timestamptz,
              eligibility_activated_by_id = ${auth.user.id}::uuid,
              eligibility_activation_reason = ${input.reason},
              eligibility_activation_counts = ${JSON.stringify(counts)}::jsonb,
              version = version + 1`;
        // Security review L2: exactly the singleton, or nothing is recorded.
        if (updated !== 1) throw new Error('scheduling_settings must contain exactly one row');
        await this.audit.record(
          {
            action: 'organization.scheduling_eligibility.activated',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'scheduling_settings', id: 'scheduling_settings' },
            reason: input.reason,
            details: counts,
          },
          tx,
        );
        return {
          state: 'ACTIVE' as const,
          unclassified: 0,
          activatedAt: now.toISOString(),
          activatedById: auth.user.id,
          pendingCounts: null,
        };
      },
      { lock: 'exclusive' },
    );
  }
}
