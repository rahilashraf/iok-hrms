import { Injectable } from '@nestjs/common';
import {
  type Assignment,
  type AssignmentCandidate,
  type AssignmentEndResponse,
  assignmentEndResponseSchema,
  type AssignmentListQuery,
  type AssignmentListResponse,
  assignmentSchema,
  type CancelWorkRecordRequest,
  type CreateAssignmentRequest,
  type CreateEngagementRequest,
  type EndRecordRequest,
  type Engagement,
  type EngagementCandidate,
  type EngagementEndResponse,
  engagementEndResponseSchema,
  type EngagementListQuery,
  type EngagementListResponse,
  engagementSchema,
  type PermissionKey,
  type UpdateAssignmentRequest,
  type UpdateEngagementRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import {
  assignmentChangeRanges,
  type DateRange,
  requestPersonRederivation,
} from '../attendance/schedule-evidence.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { parseIdempotencyKey } from '../common/idempotency/idempotency.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { effectivePhase, fromDbDate, toDbDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { mapScheduleDatabaseErrors } from '../scheduling/scheduling.service.js';
import {
  type ImpactChange as ScheduleChange,
  WorkforceImpactService,
} from '../scheduling/workforce-impact.service.js';
import { type PersonAccess, PeopleService, type PersonRow } from './people.service.js';
import { assertReaches, assignmentVisibleSql, nonSelf } from './scope-coverage.js';
import {
  assignmentSupervisedBySql,
  nameFilter,
  primarySupervisors,
} from './supervision-projection.js';
import { SupervisionService } from './supervision.service.js';
import {
  ASSIGNMENT_FROM,
  ASSIGNMENT_SELECT,
  type AssignmentRow,
  type EngagementRow,
  loadAssignments,
  loadEngagements,
  toAssignment,
} from './work-projection.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND_PERSON = 'No person with this ID.';
const NOT_FOUND_ENGAGEMENT = 'No engagement with this ID.';
const NOT_FOUND_ASSIGNMENT = 'No assignment with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';

interface EngagementLock {
  id: string;
  person_id: string;
  kind: Engagement['kind'];
  legal_employer_id: string | null;
  employment_category: Engagement['employmentCategory'];
  start_date: Date;
  end_date: Date | null;
  end_reason_category: Engagement['endReasonCategory'];
  concurrent_justification: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  version: number;
}

const validation = (path: string, message: string) =>
  new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });

/** Two inclusive date ranges (null end = open) overlap. */
function overlaps(
  aStart: string,
  aEnd: string | null,
  bStart: string,
  bEnd: string | null,
): boolean {
  return (bEnd === null || aStart <= bEnd) && (aEnd === null || bStart <= aEnd);
}

const iso = (d: Date | null) => (d ? fromDbDate(d) : null);

/**
 * Engagements and assignments (Phase 2, Batch 2.4; API-CONTRACTS §5).
 *
 * Authorization: engagement changes need organization-wide `workforce.manage` (P32); assignment
 * changes need `assignments.manage` covering the program(s) involved (organization-wide only
 * until Batch 2.8) and `workforce.read` covering the Person. Reads need `workforce.read`. A
 * Person who is hidden (age-protected without `workforce.read_minors`) makes every engagement
 * and assignment of theirs `404`, exactly like a missing one, and never appears in lists or
 * totals.
 *
 * Every mutation runs through {@link AccessMutations} (shared access-control lock; session and
 * grants re-read in the transaction) and then takes, in this order: the Person row, the
 * engagement row, the assignment rows (ascending id), and `FOR SHARE` on referenced programs,
 * positions and work locations. Database triggers enforce containment, lifecycle and reference
 * rules again; the API checks first to give clear errors.
 */
@Injectable()
export class WorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    private readonly supervision: SupervisionService,
    private readonly impact: WorkforceImpactService,
  ) {}

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async listEngagements(
    auth: AuthContext,
    personId: string,
    query: EngagementListQuery,
  ): Promise<EngagementListResponse> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const person = await this.people.loadPerson(this.prisma, personId, today);
    if (!person || !(await this.people.canSee(access, person))) throw notFound(NOT_FOUND_PERSON);
    // Cancelled records are organization-wide only (API-CONTRACTS §5); unit scopes see only
    // engagements with a covered assignment, and only those assignments (Batch 2.8).
    if (query.includeCancelled === 'true' && !access.scope.read.org) {
      throw new AppException('FORBIDDEN', {
        detail: 'Cancelled records are available to organization-wide readers only.',
      });
    }
    return {
      items: await loadEngagements(
        this.prisma,
        Prisma.sql`e.person_id = ${personId}::uuid`,
        today,
        query.includeCancelled === 'true',
        this.narrow(access, today),
      ),
    };
  }

  async getEngagement(auth: AuthContext, id: string): Promise<Engagement> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const owner = await this.prisma.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM engagements WHERE id = ${id}::uuid`;
    const person = owner[0]
      ? await this.people.loadPerson(this.prisma, owner[0].person_id, today)
      : null;
    if (!person || !(await this.people.canSee(access, person)))
      throw notFound(NOT_FOUND_ENGAGEMENT);
    // Organization-wide readers see every engagement (cancelled ones too); unit scopes only
    // an engagement with a covered assignment, narrowed to those assignments.
    const narrow = this.narrow(access, today);
    const [engagement] = await loadEngagements(
      this.prisma,
      Prisma.sql`e.id = ${id}::uuid`,
      today,
      narrow === null,
      narrow,
    );
    if (!engagement) throw notFound(NOT_FOUND_ENGAGEMENT);
    return engagement;
  }

  /** Assignment narrowing for callers without organization-wide read (null: none). */
  private narrow(access: PersonAccess, today: string): Prisma.Sql | null {
    return access.scope.read.org ? null : this.visibleSql(access, today);
  }

  async getAssignment(auth: AuthContext, id: string): Promise<Assignment> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const [assignment] = await loadAssignments(
      this.prisma,
      Prisma.sql`a.id = ${id}::uuid AND ${this.visibleSql(access, today)}`,
      today,
    );
    if (!assignment) throw notFound(NOT_FOUND_ASSIGNMENT);
    const primary = await primarySupervisors(
      this.prisma,
      [id],
      today,
      // Batch 2.8 review R7: named only when the caller may name the supervisor.
      nameFilter(access.scope.read, access.scope.readMinors, auth.user.id, today),
    );
    return { ...assignment, primarySupervisor: primary.get(id) ?? null };
  }

  /**
   * `GET /assignments`: non-cancelled assignments of visible Persons, filtered, counted and
   * paged in SQL (never in memory).
   */
  async listAssignments(
    auth: AuthContext,
    query: AssignmentListQuery,
  ): Promise<AssignmentListResponse> {
    const access = await this.access(auth);
    const today = await this.people.today(this.prisma);
    const conditions: Prisma.Sql[] = [
      this.visibleSql(access, today),
      Prisma.sql`a.status = 'ACTIVE'`,
    ];
    if (query.phase === 'current') {
      conditions.push(
        Prisma.sql`a.start_date <= ${today}::date AND (a.end_date IS NULL OR a.end_date >= ${today}::date)`,
      );
    } else if (query.phase === 'upcoming') {
      conditions.push(Prisma.sql`a.start_date > ${today}::date`);
    } else {
      conditions.push(Prisma.sql`a.end_date < ${today}::date`);
    }
    if (query.programId) conditions.push(Prisma.sql`a.program_id = ${query.programId}::uuid`);
    if (query.positionId) conditions.push(Prisma.sql`a.position_id = ${query.positionId}::uuid`);
    if (query.workLocationId)
      conditions.push(Prisma.sql`a.work_location_id = ${query.workLocationId}::uuid`);
    if (query.kind) conditions.push(Prisma.sql`a.kind = ${query.kind}::assignment_kind`);
    if (query.supervisedByMe === 'true') {
      conditions.push(assignmentSupervisedBySql(await this.ownPersonId(auth), today));
    }
    const where = Prisma.join(conditions, ' AND ');
    const direction = query.order === 'desc' ? Prisma.raw('DESC') : Prisma.raw('ASC');
    const column =
      query.sort === 'person'
        ? Prisma.raw(
            'lower(person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name))',
          )
        : query.sort === 'program'
          ? Prisma.raw('lower(pr.name::text)')
          : Prisma.raw('a.start_date');
    const from = ASSIGNMENT_FROM;
    const [rows, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<AssignmentRow[]>`
        SELECT ${ASSIGNMENT_SELECT} FROM ${from} WHERE ${where}
        ORDER BY ${column} ${direction}, a.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
      this.prisma.$queryRaw<
        { total: bigint }[]
      >`SELECT count(*) AS total FROM ${from} WHERE ${where}`,
    ]);
    const primary = await primarySupervisors(
      this.prisma,
      rows.map((r) => r.id),
      today,
      // Batch 2.8 review R7: named only when the caller may name the supervisor.
      nameFilter(access.scope.read, access.scope.readMinors, auth.user.id, today),
    );
    return {
      items: rows.map((r) => ({
        ...toAssignment(r, today),
        primarySupervisor: primary.get(r.id) ?? null,
      })),
      page: query.page,
      pageSize: query.pageSize,
      total: Number(counted[0]?.total ?? 0n),
    };
  }

  // -------------------------------------------------------------------------
  // Engagements
  // -------------------------------------------------------------------------

  async createEngagement(
    auth: AuthContext,
    personId: string,
    input: CreateEngagementRequest,
    key: string | null,
  ): Promise<IdempotentResult<Engagement>> {
    return this.forPerson(
      auth,
      ['workforce.manage'],
      personId,
      false,
      (tx, _access, person, today) =>
        this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /people/${personId}/engagements`,
            body: input,
          },
          (stored) => engagementSchema.parse(stored),
          async () => ({
            status: 201,
            body: await this.createEngagementIn(tx, auth, person, input, today),
          }),
        ),
    );
  }

  private async createEngagementIn(
    tx: Tx,
    auth: AuthContext,
    person: PersonRow,
    input: CreateEngagementRequest,
    today: string,
  ): Promise<Engagement> {
    if (person.status !== 'ACTIVE') {
      throw new AccessRefusal('CONFLICT', 'Engagements can be added only to an active person.');
    }
    const employerId =
      input.kind === 'VOLUNTEER' ? null : await this.employerFor(tx, input.legalEmployerId);
    const end = input.endDate ?? null;
    const candidates = await this.engagementCandidates(
      tx,
      person.id,
      input.kind,
      input.startDate,
      end,
      employerId,
      today,
    );
    const justification = candidates.length > 0 ? (input.concurrentJustification ?? null) : null;
    if (candidates.length > 0 && justification === null) {
      throw possibleDuplicate(
        'engagement',
        candidates,
        candidates.some((c) => c.identical)
          ? 'An identical engagement already exists. If this really is a separate relationship, resubmit with a concurrentJustification.'
          : 'This person already has an overlapping engagement of the same kind. If both are genuine, resubmit with a concurrentJustification.',
      );
    }
    const row = await tx.engagement.create({
      data: {
        personId: person.id,
        kind: input.kind,
        legalEmployerId: employerId,
        employmentCategory: input.employmentCategory ?? null,
        startDate: toDbDate(input.startDate),
        endDate: end === null ? null : toDbDate(end),
        concurrentJustification: justification === null ? null : redactFreeText(justification),
        createdById: auth.user.id,
        updatedById: auth.user.id,
      },
      select: { id: true },
    });
    const engagement = await this.reloadEngagement(tx, row.id, today);
    await this.reviseEngagement(
      tx,
      auth,
      engagement,
      person,
      'created',
      justification ?? undefined,
    );
    await this.auditWork(
      tx,
      auth,
      'workforce.engagement.created',
      'engagement',
      row.id,
      undefined,
      {
        personId: person.id,
        kind: input.kind,
        legalEmployerId: employerId,
        concurrentConfirmed: justification !== null,
      },
    );
    if (justification !== null) {
      await this.auditWork(
        tx,
        auth,
        'workforce.engagement.concurrent_confirmed',
        'engagement',
        row.id,
        justification,
        {
          personId: person.id,
          candidates: candidates.map((c) => c.id),
        },
      );
    }
    return engagement;
  }

  async updateEngagement(
    auth: AuthContext,
    id: string,
    input: UpdateEngagementRequest,
  ): Promise<Engagement> {
    return this.forEngagement(auth, ['workforce.manage'], id, async (tx, person, e, today) => {
      if (e.status === 'CANCELLED')
        throw new AccessRefusal('CONFLICT', 'A cancelled engagement cannot be changed.');
      if (e.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (e.kind === 'VOLUNTEER' && input.employmentCategory) {
        throw validation('employmentCategory', 'a volunteer engagement has no employment category');
      }
      const start = input.startDate ?? fromDbDate(e.start_date);
      const end = input.endDate !== undefined ? input.endDate : iso(e.end_date);
      if (end !== null && end < start)
        throw validation('endDate', 'must not be before the start date');
      const category =
        input.employmentCategory !== undefined ? input.employmentCategory : e.employment_category;
      const fields = [
        ...(start !== fromDbDate(e.start_date) ? ['startDate'] : []),
        ...(end !== iso(e.end_date) ? ['endDate'] : []),
        ...(category !== e.employment_category ? ['employmentCategory'] : []),
      ];
      if (fields.length === 0) return this.reloadEngagement(tx, id, today);
      await this.assertContains(tx, id, start, end);
      // A date correction re-evaluates same-kind overlaps from scratch. A justification stored
      // earlier is never reused: which overlap it confirmed is not recorded reliably on the row,
      // so any overlap after the correction needs a fresh justification in this request (P15).
      let justification: string | null = null;
      let candidates: EngagementCandidate[] = [];
      if (fields.includes('startDate') || fields.includes('endDate')) {
        candidates = await this.engagementCandidates(
          tx,
          person.id,
          e.kind,
          start,
          end,
          e.legal_employer_id,
          today,
          id,
        );
        if (candidates.length > 0) {
          justification = input.concurrentJustification ?? null;
          if (justification === null) {
            throw possibleDuplicate(
              'engagement',
              candidates,
              'The corrected dates overlap another engagement of the same kind. Resubmit with a concurrentJustification if both are genuine.',
            );
          }
        }
      }
      await tx.engagement.update({
        where: { id },
        data: {
          startDate: toDbDate(start),
          endDate: end === null ? null : toDbDate(end),
          // An engagement reopened by a correction has no end reason.
          ...(end === null ? { endReasonCategory: null } : {}),
          employmentCategory: category,
          ...(justification !== null
            ? { concurrentJustification: redactFreeText(justification) }
            : {}),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      const engagement = await this.reloadEngagement(tx, id, today);
      await this.reviseEngagement(tx, auth, engagement, person, 'corrected', input.reason);
      await this.auditWork(
        tx,
        auth,
        'workforce.engagement.corrected',
        'engagement',
        id,
        input.reason,
        {
          personId: person.id,
          fields,
          concurrentConfirmed: justification !== null,
        },
      );
      if (justification !== null) {
        await this.auditWork(
          tx,
          auth,
          'workforce.engagement.concurrent_confirmed',
          'engagement',
          id,
          justification,
          {
            personId: person.id,
            candidates: candidates.map((c) => c.id),
            confirmedBy: 'correction',
          },
        );
      }
      return engagement;
    });
  }

  /**
   * End an engagement: assignments running past the new end date are ended on it (the same end
   * reason), in the same transaction; assignments that would start after it must be cancelled or
   * corrected first (`409`, nothing is cancelled silently). Supervision arrives in Batch 2.7.
   */
  async endEngagement(
    auth: AuthContext,
    id: string,
    input: EndRecordRequest,
    rawKey?: string | string[],
  ): Promise<IdempotentResult<EngagementEndResponse>> {
    // Review F3/F4: the key is parsed only with a resolution (Phase 2 requests are unchanged),
    // and a resolution without a key is refused before any lock is taken.
    const key = this.resolutionKey(input, rawKey);
    return this.mapResolutionErrors(
      input,
      this.forEngagement(
        auth,
        ['workforce.manage'],
        id,
        async (tx, person, e, today, grants) =>
          this.resolving(
            tx,
            auth,
            key,
            `POST /engagements/${id}/end`,
            input,
            engagementEndResponseSchema,
            async () => {
              if (e.status === 'CANCELLED')
                throw new AccessRefusal('CONFLICT', 'A cancelled engagement cannot be ended.');
              if (e.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
              const start = fromDbDate(e.start_date);
              if (input.endDate < start)
                throw validation('endDate', 'must not be before the start date');
              const current = iso(e.end_date);
              if (current !== null && input.endDate > current) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'The engagement already ends earlier. Use a correction to extend it.',
                );
              }
              const assignments = await this.lockAssignments(
                tx,
                Prisma.sql`engagement_id = ${id}::uuid AND status = 'ACTIVE'`,
              );
              const later = assignments.filter((a) => fromDbDate(a.start_date) > input.endDate);
              if (later.length > 0) {
                throw new AccessRefusal(
                  'CONFLICT',
                  `${later.length} assignment(s) start after this end date. Cancel or correct them first.`,
                );
              }
              // Phase 3 (P3): refuse, before any write, if ending these assignments would strand
              // scheduled duties or templates (resolutions are Batch 3.2).
              const impactPlan = await this.impact.prepare(
                { tx, auth, grants, today },
                assignments
                  .filter((a) => a.end_date === null || fromDbDate(a.end_date) > input.endDate)
                  .map((a): ScheduleChange => ({
                    assignmentId: a.id,
                    change: 'END',
                    date: input.endDate,
                  })),
                input.scheduleResolution,
                input.reason,
              );
              const ended: string[] = [];
              const endedSupervision: string[] = [];
              for (const a of assignments) {
                const aEnd = iso(a.end_date);
                if (aEnd !== null && aEnd <= input.endDate) continue;
                // Its supervision ends with it (Batch 2.7), before the assignment row changes.
                endedSupervision.push(
                  ...(await this.supervision.cascadeForAssignment(
                    tx,
                    auth,
                    a.id,
                    person,
                    { op: 'end', endDate: input.endDate },
                    input.reason,
                    today,
                  )),
                );
                await tx.assignment.update({
                  where: { id: a.id },
                  data: {
                    endDate: toDbDate(input.endDate),
                    endReasonCategory: input.endReasonCategory,
                    updatedById: auth.user.id,
                    version: { increment: 1 },
                  },
                });
                const updated = await this.reloadAssignment(tx, a.id, today);
                await this.reviseAssignment(tx, auth, updated, person, 'ended', input.reason);
                await this.auditWork(
                  tx,
                  auth,
                  'workforce.assignment.ended',
                  'assignment',
                  a.id,
                  input.reason,
                  {
                    personId: person.id,
                    engagementId: id,
                    endReasonCategory: input.endReasonCategory,
                    viaEngagement: true,
                  },
                );
                ended.push(a.id);
              }
              // Batch 3.2 (R4.6): one resolution for every ended assignment, same transaction.
              if (impactPlan) await this.impact.apply({ tx, auth, grants, today, key }, impactPlan);
              await tx.engagement.update({
                where: { id },
                data: {
                  endDate: toDbDate(input.endDate),
                  endReasonCategory: input.endReasonCategory,
                  updatedById: auth.user.id,
                  version: { increment: 1 },
                },
              });
              const engagement = await this.reloadEngagement(tx, id, today);
              await this.reviseEngagement(tx, auth, engagement, person, 'ended', input.reason);
              await this.auditWork(
                tx,
                auth,
                'workforce.engagement.ended',
                'engagement',
                id,
                input.reason,
                {
                  personId: person.id,
                  endReasonCategory: input.endReasonCategory,
                  endedAssignmentIds: ended,
                  endedSupervisionIds: endedSupervision,
                },
              );
              return {
                engagement,
                endedAssignmentIds: ended,
                endedSupervisionIds: endedSupervision,
              };
            },
          ),
        { lock: input.scheduleResolution ? 'exclusive' : 'shared' },
      ),
    );
  }

  /**
   * Cancel an engagement entered in error. Refused (`409`) if a non-cancelled assignment has
   * already started; its upcoming assignments are cancelled with it.
   */
  async cancelEngagement(
    auth: AuthContext,
    id: string,
    input: CancelWorkRecordRequest,
    rawKey?: string | string[],
  ): Promise<IdempotentResult<Engagement>> {
    // Review F3/F4: the key is parsed only with a resolution (Phase 2 requests are unchanged),
    // and a resolution without a key is refused before any lock is taken.
    const key = this.resolutionKey(input, rawKey);
    return this.mapResolutionErrors(
      input,
      this.forEngagement(
        auth,
        ['workforce.manage'],
        id,
        async (tx, person, e, today, grants) =>
          this.resolving(
            tx,
            auth,
            key,
            `POST /engagements/${id}/cancel`,
            input,
            engagementSchema,
            async () => {
              if (e.status === 'CANCELLED')
                throw new AccessRefusal('CONFLICT', 'The engagement is already cancelled.');
              if (e.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
              const assignments = await this.lockAssignments(
                tx,
                Prisma.sql`engagement_id = ${id}::uuid AND status = 'ACTIVE'`,
              );
              if (assignments.some((a) => fromDbDate(a.start_date) <= today)) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'An assignment of this engagement has already started, so it was not entered in error. End the engagement instead.',
                );
              }
              const impactPlan = await this.impact.prepare(
                { tx, auth, grants, today },
                assignments.map((a): ScheduleChange => ({ assignmentId: a.id, change: 'CANCEL' })),
                input.scheduleResolution,
                input.reason,
              );
              const now = this.clock.now();
              const cancelledSupervision: string[] = [];
              for (const a of assignments) {
                cancelledSupervision.push(
                  ...(await this.supervision.cascadeForAssignment(
                    tx,
                    auth,
                    a.id,
                    person,
                    { op: 'cancel' },
                    input.reason,
                    today,
                  )),
                );
                await tx.assignment.update({
                  where: { id: a.id },
                  data: {
                    status: 'CANCELLED',
                    cancelledAt: now,
                    updatedById: auth.user.id,
                    version: { increment: 1 },
                  },
                });
                const updated = await this.reloadAssignment(tx, a.id, today);
                await this.reviseAssignment(tx, auth, updated, person, 'cancelled', input.reason);
                await this.auditWork(
                  tx,
                  auth,
                  'workforce.assignment.cancelled',
                  'assignment',
                  a.id,
                  input.reason,
                  {
                    personId: person.id,
                    engagementId: id,
                    viaEngagement: true,
                  },
                );
              }
              if (impactPlan) await this.impact.apply({ tx, auth, grants, today, key }, impactPlan);
              await tx.engagement.update({
                where: { id },
                data: {
                  status: 'CANCELLED',
                  cancelledAt: now,
                  updatedById: auth.user.id,
                  version: { increment: 1 },
                },
              });
              const engagement = await this.reloadEngagement(tx, id, today);
              await this.reviseEngagement(tx, auth, engagement, person, 'cancelled', input.reason);
              await this.auditWork(
                tx,
                auth,
                'workforce.engagement.cancelled',
                'engagement',
                id,
                input.reason,
                {
                  personId: person.id,
                  cancelledAssignmentIds: assignments.map((a) => a.id),
                  cancelledSupervisionIds: cancelledSupervision,
                },
              );
              return engagement;
            },
          ),
        { lock: input.scheduleResolution ? 'exclusive' : 'shared' },
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Assignments
  // -------------------------------------------------------------------------

  async createAssignment(
    auth: AuthContext,
    engagementId: string,
    input: CreateAssignmentRequest,
    key: string | null,
  ): Promise<IdempotentResult<Assignment>> {
    // Batch 2.8: `assignments.manage` may be PROGRAM-scoped, so no organization-wide guard;
    // the new program's coverage is checked before any replay, inside the transaction.
    return this.forEngagement(
      auth,
      [],
      engagementId,
      async (tx, person, e, today, grants) => {
        await this.assertProgramCovered(auth, grants, input.programId, 'create', tx);
        return this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /engagements/${engagementId}/assignments`,
            body: input,
          },
          (stored) => assignmentSchema.parse(stored),
          async () => ({
            status: 201,
            body: await this.createAssignmentIn(tx, auth, grants, person, e, input, today),
          }),
        );
      },
      { requireRead: true },
    );
  }

  private async createAssignmentIn(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    person: PersonRow,
    e: EngagementLock,
    input: CreateAssignmentRequest,
    today: string,
  ): Promise<Assignment> {
    if (e.status === 'CANCELLED')
      throw new AccessRefusal('CONFLICT', 'A cancelled engagement cannot get assignments.');
    await this.assertProgramCovered(auth, grants, input.programId, 'create', tx);
    await this.assertReferences(tx, {
      programId: input.programId,
      positionId: input.positionId,
      workLocationId: input.workLocationId ?? null,
    });
    const end = input.endDate ?? null;
    this.assertWithin(e, input.startDate, end);
    const candidates = await this.assignmentCandidates(
      tx,
      e.id,
      input.positionId,
      input.programId,
      input.kind,
      input.startDate,
      end,
      today,
    );
    const justification = candidates.length > 0 ? (input.duplicateJustification ?? null) : null;
    if (candidates.length > 0 && justification === null) {
      throw possibleDuplicate(
        'assignment',
        candidates,
        'This engagement already has the same position, program and kind for overlapping dates. If both are genuine, resubmit with a duplicateJustification.',
      );
    }
    // Batch 2.8 review (Q4): note whether this creation widens the creator's own unit-scope
    // coverage of the Person (F4, Option 1: allowed, audited).
    const coveredBefore = await this.personCoverage(auth, grants, person.id, today, tx);
    const row = await tx.assignment.create({
      data: {
        engagementId: e.id,
        personId: person.id,
        kind: input.kind,
        positionId: input.positionId,
        programId: input.programId,
        workLocationId: input.workLocationId ?? null,
        startDate: toDbDate(input.startDate),
        endDate: end === null ? null : toDbDate(end),
        duplicateJustification: justification === null ? null : redactFreeText(justification),
        createdById: auth.user.id,
        updatedById: auth.user.id,
      },
      select: { id: true },
    });
    const assignment = await this.reloadAssignment(tx, row.id, today);
    const extended = await this.coverageExtension(
      auth,
      grants,
      person.id,
      today,
      tx,
      coveredBefore,
    );
    await this.reviseAssignment(
      tx,
      auth,
      assignment,
      person,
      'created',
      justification ?? undefined,
    );
    await this.auditWork(
      tx,
      auth,
      'workforce.assignment.created',
      'assignment',
      row.id,
      undefined,
      {
        personId: person.id,
        engagementId: e.id,
        programId: input.programId,
        positionId: input.positionId,
        workLocationId: input.workLocationId ?? null,
        kind: input.kind,
        duplicateConfirmed: justification !== null,
        ...extended,
      },
    );
    if (justification !== null) {
      await this.auditWork(
        tx,
        auth,
        'workforce.assignment.duplicate_confirmed',
        'assignment',
        row.id,
        justification,
        {
          personId: person.id,
          candidates: candidates.map((c) => c.id),
        },
      );
    }
    return assignment;
  }

  async updateAssignment(
    auth: AuthContext,
    id: string,
    input: UpdateAssignmentRequest,
    rawKey?: string | string[],
  ): Promise<IdempotentResult<Assignment>> {
    // Review F3/F4: the key is parsed only with a resolution (Phase 2 requests are unchanged),
    // and a resolution without a key is refused before any lock is taken.
    const key = this.resolutionKey(input, rawKey);
    return this.mapResolutionErrors(
      input,
      this.forAssignment(
        auth,
        id,
        async (tx, grants, person, e, a, today) =>
          this.resolving(
            tx,
            auth,
            key,
            `PATCH /assignments/${id}`,
            input,
            assignmentSchema,
            async () => {
              if (a.status === 'CANCELLED')
                throw new AccessRefusal('CONFLICT', 'A cancelled assignment cannot be changed.');
              if (a.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
              const next = {
                kind: input.kind ?? a.kind,
                // Ids compare case-insensitively with the stored (lowercase) ids (4.1A review S7).
                positionId: input.positionId?.toLowerCase() ?? a.position_id,
                programId: input.programId?.toLowerCase() ?? a.program_id,
                workLocationId:
                  input.workLocationId !== undefined
                    ? (input.workLocationId?.toLowerCase() ?? null)
                    : a.work_location_id,
                startDate: input.startDate ?? fromDbDate(a.start_date),
                endDate: input.endDate !== undefined ? input.endDate : iso(a.end_date),
              };
              if (next.endDate !== null && next.endDate < next.startDate) {
                throw validation('endDate', 'must not be before the start date');
              }
              const fields = (
                [
                  ['kind', a.kind],
                  ['positionId', a.position_id],
                  ['programId', a.program_id],
                  ['workLocationId', a.work_location_id],
                  ['startDate', fromDbDate(a.start_date)],
                  ['endDate', iso(a.end_date)],
                ] as const
              )
                .filter(([field, before]) => next[field] !== before)
                .map(([field]) => field);
              if (fields.length === 0) return this.reloadAssignment(tx, id, today);

              // A transfer needs authority over BOTH programs (organization-wide until Batch 2.8).
              const transferred = next.programId !== a.program_id;
              await this.assertProgramCovered(
                auth,
                grants,
                a.program_id,
                transferred ? 'transfer' : 'correct',
                tx,
              );
              if (transferred)
                await this.assertProgramCovered(auth, grants, next.programId, 'transfer', tx);
              // Reinstating an ended assignment (outside every unit scope) needs organization scope.
              const wasEnded = a.end_date !== null && fromDbDate(a.end_date) < today;
              const reinstating = wasEnded && (next.endDate === null || next.endDate >= today);
              // Q4 marker: a transfer or a reinstatement can widen the actor's own unit-scope coverage
              // (security re-review finding 2); a plain correction of a covered assignment cannot.
              const coveredBefore =
                transferred || reinstating
                  ? await this.personCoverage(auth, grants, person.id, today, tx)
                  : null;
              if (reinstating) {
                if (
                  !(await this.authz.grantsCover(
                    grants,
                    auth,
                    'assignments.manage',
                    ORGANIZATION_TARGET,
                  ))
                ) {
                  throw new AccessRefusal(
                    'FORBIDDEN',
                    'Reinstating an ended assignment needs organization-wide authority.',
                  );
                }
              }
              await this.assertReferences(tx, {
                programId: fields.includes('programId') ? next.programId : null,
                positionId: fields.includes('positionId') ? next.positionId : null,
                workLocationId: fields.includes('workLocationId') ? next.workLocationId : null,
              });
              this.assertWithin(e, next.startDate, next.endDate);
              // Phase 3 (P3): a correction that narrows the dates or transfers the assignment must not
              // strand scheduled duties or templates (refused; resolutions are Batch 3.2).
              const scheduleChanges: ScheduleChange[] = [];
              if (transferred) scheduleChanges.push({ assignmentId: id, change: 'TRANSFER' });
              if (next.startDate > fromDbDate(a.start_date)) {
                scheduleChanges.push({
                  assignmentId: id,
                  change: 'START_LATER',
                  date: next.startDate,
                });
              }
              if (
                next.endDate !== null &&
                (a.end_date === null || next.endDate < fromDbDate(a.end_date))
              ) {
                scheduleChanges.push({ assignmentId: id, change: 'END', date: next.endDate });
              }
              // Batch 4.1A (H1, H3): a position or program change takes effect at one
              // authoritative instant, shared by the Phase 3 transfer cut (rule TR), the
              // workforce revision and the assignment context history (database trigger).
              const contextChanged = transferred || next.positionId !== a.position_id;
              const transitionAt = this.clock.now();
              if (contextChanged) {
                // The database refuses a transition that is not later than the current
                // context's start (a zero-length or backwards interval); answer it cleanly.
                const current = await tx.$queryRaw<{ valid_from: Date | null }[]>`
                  SELECT valid_from FROM assignment_context_history
                  WHERE assignment_id = ${id}::uuid AND valid_to IS NULL`;
                const from = current[0]?.valid_from ?? null;
                if (from !== null && transitionAt.getTime() <= from.getTime()) {
                  throw new AccessRefusal(
                    'CONFLICT',
                    'The assignment’s position or program changed at this same moment. Reload it and try again.',
                  );
                }
              }
              const impactPlan = await this.impact.prepare(
                { tx, auth, grants, today, transitionAt },
                scheduleChanges.map((c) =>
                  c.change === 'TRANSFER' ? { ...c, toProgramId: next.programId } : c,
                ),
                input.scheduleResolution,
                input.reason,
              );
              // Its ACTIVE supervision must still fit (Batch 2.7); a transfer is re-checked for
              // same-program mutual supervision by the database guard (P41), answered with 409.
              if (fields.includes('startDate') || fields.includes('endDate')) {
                await this.supervision.assertAssignmentContains(
                  tx,
                  id,
                  next.startDate,
                  next.endDate,
                );
              }
              // A change to any matching field (kind, position, program, dates) re-evaluates exact
              // duplicates from scratch. A justification stored earlier is never reused: any duplicate
              // after the correction needs a fresh justification in this request.
              let justification: string | null = null;
              let candidates: AssignmentCandidate[] = [];
              if (fields.some((f) => f !== 'workLocationId')) {
                candidates = await this.assignmentCandidates(
                  tx,
                  e.id,
                  next.positionId,
                  next.programId,
                  next.kind,
                  next.startDate,
                  next.endDate,
                  today,
                  id,
                );
                if (candidates.length > 0) {
                  justification = input.duplicateJustification ?? null;
                  if (justification === null) {
                    throw possibleDuplicate(
                      'assignment',
                      candidates,
                      'The correction makes this an exact duplicate of another assignment. Resubmit with a duplicateJustification if both are genuine.',
                    );
                  }
                }
              }
              if (contextChanged) {
                // Transaction-local; kept until commit so deferred checks can read it.
                await tx.$executeRaw`SELECT set_config('iok.assignment_transition_at', ${transitionAt.toISOString()}, true)`;
              }
              await this.supervision.guardedAssignmentWrite(
                tx.assignment.update({
                  where: { id },
                  data: {
                    kind: next.kind,
                    positionId: next.positionId,
                    programId: next.programId,
                    workLocationId: next.workLocationId,
                    startDate: toDbDate(next.startDate),
                    endDate: next.endDate === null ? null : toDbDate(next.endDate),
                    ...(next.endDate === null ? { endReasonCategory: null } : {}),
                    ...(justification !== null
                      ? { duplicateJustification: redactFreeText(justification) }
                      : {}),
                    updatedById: auth.user.id,
                    version: { increment: 1 },
                  },
                }),
              );
              // Batch 3.2 (R4.7): the schedule resolution, after the Phase 2 write, same transaction.
              if (impactPlan)
                await this.impact.apply({ tx, auth, grants, today, key, transitionAt }, impactPlan);
              const assignment = await this.reloadAssignment(tx, id, today);
              const extended = coveredBefore
                ? await this.coverageExtension(auth, grants, person.id, today, tx, coveredBefore)
                : {};
              await this.reviseAssignment(
                tx,
                auth,
                assignment,
                person,
                transferred ? 'transferred' : 'corrected',
                input.reason,
                contextChanged ? transitionAt : undefined,
              );
              await this.auditWork(
                tx,
                auth,
                transferred ? 'workforce.assignment.transferred' : 'workforce.assignment.corrected',
                'assignment',
                id,
                input.reason,
                {
                  personId: person.id,
                  fields,
                  ...(transferred
                    ? { fromProgramId: a.program_id, toProgramId: next.programId }
                    : {}),
                  duplicateConfirmed: justification !== null,
                  ...extended,
                },
              );
              if (justification !== null) {
                await this.auditWork(
                  tx,
                  auth,
                  'workforce.assignment.duplicate_confirmed',
                  'assignment',
                  id,
                  justification,
                  {
                    personId: person.id,
                    candidates: candidates.map((c) => c.id),
                    confirmedBy: 'correction',
                  },
                );
              }
              return assignment;
            },
          ),
        input.scheduleResolution ? 'exclusive' : 'shared',
      ),
    );
  }

  async endAssignment(
    auth: AuthContext,
    id: string,
    input: EndRecordRequest,
    rawKey?: string | string[],
  ): Promise<IdempotentResult<AssignmentEndResponse>> {
    // Review F3/F4: the key is parsed only with a resolution (Phase 2 requests are unchanged),
    // and a resolution without a key is refused before any lock is taken.
    const key = this.resolutionKey(input, rawKey);
    return this.mapResolutionErrors(
      input,
      this.forAssignment(
        auth,
        id,
        async (tx, grants, person, e, a, today) =>
          this.resolving(
            tx,
            auth,
            key,
            `POST /assignments/${id}/end`,
            input,
            assignmentEndResponseSchema,
            async () => {
              if (a.status === 'CANCELLED')
                throw new AccessRefusal('CONFLICT', 'A cancelled assignment cannot be ended.');
              if (a.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
              await this.assertProgramCovered(auth, grants, a.program_id, 'end', tx);
              if (input.endDate < fromDbDate(a.start_date))
                throw validation('endDate', 'must not be before the start date');
              const current = iso(a.end_date);
              if (current !== null && input.endDate > current) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'The assignment already ends earlier. Use a correction to extend it.',
                );
              }
              this.assertWithin(e, fromDbDate(a.start_date), input.endDate);
              const impactPlan = await this.impact.prepare(
                { tx, auth, grants, today },
                [{ assignmentId: id, change: 'END', date: input.endDate }],
                input.scheduleResolution,
                input.reason,
              );
              const endedSupervisionIds = await this.supervision.cascadeForAssignment(
                tx,
                auth,
                id,
                person,
                { op: 'end', endDate: input.endDate },
                input.reason,
                today,
              );
              await tx.assignment.update({
                where: { id },
                data: {
                  endDate: toDbDate(input.endDate),
                  endReasonCategory: input.endReasonCategory,
                  updatedById: auth.user.id,
                  version: { increment: 1 },
                },
              });
              if (impactPlan) await this.impact.apply({ tx, auth, grants, today, key }, impactPlan);
              const assignment = await this.reloadAssignment(tx, id, today);
              await this.reviseAssignment(tx, auth, assignment, person, 'ended', input.reason);
              await this.auditWork(
                tx,
                auth,
                'workforce.assignment.ended',
                'assignment',
                id,
                input.reason,
                {
                  personId: person.id,
                  engagementId: e.id,
                  endReasonCategory: input.endReasonCategory,
                  endedSupervisionIds,
                },
              );
              return { assignment, endedSupervisionIds };
            },
          ),
        input.scheduleResolution ? 'exclusive' : 'shared',
      ),
    );
  }

  async cancelAssignment(
    auth: AuthContext,
    id: string,
    input: CancelWorkRecordRequest,
    rawKey?: string | string[],
  ): Promise<IdempotentResult<Assignment>> {
    // Review F3/F4: the key is parsed only with a resolution (Phase 2 requests are unchanged),
    // and a resolution without a key is refused before any lock is taken.
    const key = this.resolutionKey(input, rawKey);
    return this.mapResolutionErrors(
      input,
      this.forAssignment(
        auth,
        id,
        async (tx, grants, person, e, a, today) =>
          this.resolving(
            tx,
            auth,
            key,
            `POST /assignments/${id}/cancel`,
            input,
            assignmentSchema,
            async () => {
              if (a.status === 'CANCELLED')
                throw new AccessRefusal('CONFLICT', 'The assignment is already cancelled.');
              if (a.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
              await this.assertProgramCovered(auth, grants, a.program_id, 'cancel', tx);
              const impactPlan = await this.impact.prepare(
                { tx, auth, grants, today },
                [{ assignmentId: id, change: 'CANCEL' }],
                input.scheduleResolution,
                input.reason,
              );
              const cancelledSupervisionIds = await this.supervision.cascadeForAssignment(
                tx,
                auth,
                id,
                person,
                { op: 'cancel' },
                input.reason,
                today,
              );
              await tx.assignment.update({
                where: { id },
                data: {
                  status: 'CANCELLED',
                  cancelledAt: this.clock.now(),
                  updatedById: auth.user.id,
                  version: { increment: 1 },
                },
              });
              if (impactPlan) await this.impact.apply({ tx, auth, grants, today, key }, impactPlan);
              const assignment = await this.reloadAssignment(tx, id, today);
              await this.reviseAssignment(tx, auth, assignment, person, 'cancelled', input.reason);
              await this.auditWork(
                tx,
                auth,
                'workforce.assignment.cancelled',
                'assignment',
                id,
                input.reason,
                {
                  personId: person.id,
                  engagementId: e.id,
                  cancelledSupervisionIds,
                },
              );
              return assignment;
            },
          ),
        input.scheduleResolution ? 'exclusive' : 'shared',
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Shared internals
  // -------------------------------------------------------------------------

  /** The Idempotency-Key of a resolution request (required with `scheduleResolution`). */
  private resolutionKey(
    input: { scheduleResolution?: unknown },
    rawKey: string | string[] | undefined,
  ): string | null {
    if (input.scheduleResolution === undefined) return null;
    const key = parseIdempotencyKey(rawKey);
    if (key === null) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'An Idempotency-Key header (a UUID) is required with a scheduleResolution.',
      });
    }
    return key;
  }

  /**
   * Review H1: with a resolution, a commit-time schedule refusal (overlap, containment, slot
   * rules, serialization) is a `409`, as on the scheduling routes. Phase 2 requests without a
   * resolution keep their exact error behaviour.
   */
  private mapResolutionErrors<T>(
    input: { scheduleResolution?: unknown },
    work: Promise<T>,
  ): Promise<T> {
    return input.scheduleResolution === undefined ? work : mapScheduleDatabaseErrors(work);
  }

  /**
   * Batch 3.2 (R4.7): a Phase 2 change that carries a `scheduleResolution` is idempotent and
   * needs an `Idempotency-Key` (a replay returns the first result). Without a resolution it runs
   * exactly as before. Called first inside the transaction, after authorization.
   */
  private async resolving<T>(
    tx: Tx,
    auth: AuthContext,
    key: string | null,
    scope: string,
    input: { scheduleResolution?: unknown },
    schema: { parse: (value: unknown) => T },
    work: () => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    if (input.scheduleResolution === undefined) {
      return { status: 200, body: await work(), replayed: false };
    }
    if (key === null) {
      throw new AccessRefusal(
        'VALIDATION_FAILED',
        'An Idempotency-Key header (a UUID) is required with a scheduleResolution.',
      );
    }
    return this.idempotency.run(
      tx,
      { actorUserId: auth.user.id, key, scope, body: input },
      (stored) => schema.parse(stored),
      async () => ({ status: 200, body: await work() }),
    );
  }

  private async access(auth: AuthContext): Promise<PersonAccess> {
    return this.people.accessFrom(auth, await this.authz.grantsFor(auth));
  }

  /** The caller's own linked Person (current value; null when unlinked). */
  private async ownPersonId(auth: AuthContext): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    return rows[0]?.person_id ?? null;
  }

  /**
   * Visible assignment rows (alias `a`): covered by `workforce.read` (organization; or current
   * or upcoming in a covered program; or supervised by the caller's anchor, Batch 2.8) and the
   * holder satisfies age protection. The `listPredicate()` side of the parity invariant.
   */
  private visibleSql(access: PersonAccess, today: string): Prisma.Sql {
    return assignmentVisibleSql(access.scope.read, access.scope.readMinors, 'a', today);
  }

  /**
   * A mutation on one Person: `permissions` organization-wide (re-read under the SHARED access
   * lock), then the Person row `FOR UPDATE`. A missing or hidden Person is `404`. With
   * `requireRead`, the Person must also be covered by `workforce.read` (assignment changes).
   */
  private forPerson<T>(
    auth: AuthContext,
    permissions: readonly PermissionKey[],
    personId: string,
    requireRead: boolean,
    work: (
      tx: Tx,
      access: PersonAccess,
      person: PersonRow,
      today: string,
      grants: Grants,
    ) => Promise<T>,
    notFoundDetail = NOT_FOUND_PERSON,
    lock: 'shared' | 'exclusive' = 'shared',
  ): Promise<T> {
    return this.mutations.run(
      auth,
      permissions,
      async (tx, grants) => {
        const access = await this.people.accessFrom(auth, grants, tx);
        if (requireRead) {
          assertReaches(access.scope.manageAssignments, 'assignments.manage', 'transaction');
        }
        const today = await this.people.today(tx);
        const person = await this.people.loadPerson(tx, personId, today, 'update');
        // Assignment changes (`requireRead`): the Person must be visible to the caller under
        // its scopes (Batch 2.8), re-evaluated under the Person row lock. Engagement changes
        // need organization-wide `workforce.manage`, so organization-wide age rules apply.
        const hidden =
          !person ||
          (requireRead
            ? !(await this.people.canSee(access, person))
            : person.age_protected && !access.readMinors);
        if (hidden) throw new AccessRefusal('NOT_FOUND', notFoundDetail);
        if (person.status === 'MERGED')
          throw new AccessRefusal('CONFLICT', 'A merged person cannot be changed.');
        return work(tx, access, person, today, grants);
      },
      // C7 (S41): a change that resolves schedule impact takes the access lock exclusively.
      { lock },
    );
  }

  /** A mutation on one engagement: its Person locked first, then the engagement row. */
  private async forEngagement<T>(
    auth: AuthContext,
    permissions: readonly PermissionKey[],
    engagementId: string,
    work: (
      tx: Tx,
      person: PersonRow,
      e: EngagementLock,
      today: string,
      grants: Grants,
    ) => Promise<T>,
    options: { requireRead?: boolean; lock?: 'shared' | 'exclusive' } = {},
  ): Promise<T> {
    const owner = await this.prisma.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM engagements WHERE id = ${engagementId}::uuid`;
    // Unknown engagement: the same 404 as a hidden one (no Person to lock).
    const personId = owner[0]?.person_id ?? '00000000-0000-0000-0000-000000000000';
    return this.forPerson(
      auth,
      permissions,
      personId,
      options.requireRead ?? false,
      async (tx, _access, person, today, grants) => {
        const rows = await tx.$queryRaw<EngagementLock[]>`
          SELECT id, person_id, kind, legal_employer_id, employment_category, start_date, end_date,
                 end_reason_category, concurrent_justification, status, version
          FROM engagements WHERE id = ${engagementId}::uuid AND person_id = ${person.id}::uuid FOR UPDATE`;
        const e = rows[0];
        if (!e) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ENGAGEMENT);
        return work(tx, person, e, today, grants);
      },
      NOT_FOUND_ENGAGEMENT,
      options.lock ?? 'shared',
    );
  }

  /** A mutation on one assignment: Person → engagement → assignment, all locked. */
  private async forAssignment<T>(
    auth: AuthContext,
    assignmentId: string,
    work: (
      tx: Tx,
      grants: Grants,
      person: PersonRow,
      e: EngagementLock,
      a: AssignmentLock,
      today: string,
    ) => Promise<T>,
    lock: 'shared' | 'exclusive' = 'shared',
  ): Promise<T> {
    const owner = await this.prisma.$queryRaw<{ engagement_id: string }[]>`
      SELECT engagement_id FROM assignments WHERE id = ${assignmentId}::uuid`;
    const engagementId = owner[0]?.engagement_id ?? '00000000-0000-0000-0000-000000000000';
    // Batch 2.8: no organization-wide guard; each operation checks the program(s) involved,
    // and the assignment itself must be visible (covered) to the caller, or it is a 404:
    // ended and cancelled assignments are outside every unit scope (P22).
    return this.forEngagement(
      auth,
      [],
      engagementId,
      async (tx, person, e, today, grants) => {
        const [a] = await this.lockAssignments(
          tx,
          Prisma.sql`id = ${assignmentId}::uuid AND engagement_id = ${e.id}::uuid`,
        );
        if (!a) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
        const access = await this.people.accessFrom(auth, grants, tx);
        if (
          !access.scope.read.org &&
          !(await this.authz.grantsCover(
            nonSelf(grants),
            auth,
            'workforce.read',
            { type: 'assignment', assignmentId, asOf: today },
            tx,
          ))
        ) {
          throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
        }
        // Security review finding 1: without organization-wide `assignments.manage`, the
        // manage authority must cover this assignment itself (current or upcoming in a covered
        // program, P22), not merely its program: ended and cancelled records stay
        // organization-only for every change, whatever the caller's read scope.
        if (
          !access.scope.manageAssignments.org &&
          !(await this.authz.grantsCover(
            grants,
            auth,
            'assignments.manage',
            { type: 'assignment', assignmentId, asOf: today },
            tx,
          ))
        ) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'Only current or upcoming assignments in your programs can be changed.',
            {
              action: 'access.denied',
              subject: { type: 'assignment', id: assignmentId },
              details: { required: ['assignments.manage'], where: 'assignment:scope' },
            },
          );
        }
        return work(tx, grants, person, e, a, today);
      },
      { requireRead: true, lock },
    ).catch((error: unknown) => {
      // A missing assignment and a hidden one look the same.
      if (error instanceof AppException && error.code === 'NOT_FOUND')
        throw notFound(NOT_FOUND_ASSIGNMENT);
      throw error;
    });
  }

  private lockAssignments(tx: Tx, where: Prisma.Sql): Promise<AssignmentLock[]> {
    return tx.$queryRaw<AssignmentLock[]>`
      SELECT id, engagement_id, kind, position_id, program_id, work_location_id, start_date, end_date,
             duplicate_justification, status, version
      FROM assignments WHERE ${where} ORDER BY id FOR UPDATE`;
  }

  /** The legal employer of a paid engagement: the given one, or the sole active one (A20). */
  private async employerFor(tx: Tx, given: string | undefined): Promise<string> {
    const rows = await tx.$queryRaw<{ id: string; status: string }[]>`
      SELECT id, status::text FROM legal_employers ORDER BY created_at FOR SHARE`;
    const active = rows.filter((r) => r.status === 'ACTIVE');
    if (given !== undefined) {
      if (!active.some((r) => r.id === given)) {
        throw validation('legalEmployerId', 'must be an active legal employer');
      }
      return given;
    }
    if (active.length === 1 && active[0]) return active[0].id;
    if (active.length === 0)
      throw new AccessRefusal('CONFLICT', 'No active legal employer exists.');
    throw validation('legalEmployerId', 'choose the legal employer');
  }

  /** Non-cancelled same-kind engagements of the Person overlapping the dates (P15). */
  private async engagementCandidates(
    tx: Tx,
    personId: string,
    kind: Engagement['kind'],
    start: string,
    end: string | null,
    employerId: string | null,
    today: string,
    excludeId?: string,
  ): Promise<EngagementCandidate[]> {
    const rows = await tx.$queryRaw<EngagementRow[]>`
      SELECT id, person_id, kind, legal_employer_id, NULL::text AS legal_name, employment_category,
             start_date, end_date, end_reason_category, concurrent_justification, status,
             created_at, updated_at, version
      FROM engagements
      WHERE person_id = ${personId}::uuid AND kind = ${kind}::engagement_kind AND status = 'ACTIVE'
        AND ${excludeId ? Prisma.sql`id <> ${excludeId}::uuid` : Prisma.sql`TRUE`}
      ORDER BY start_date, id`;
    return rows
      .filter((r) => overlaps(start, end, fromDbDate(r.start_date), iso(r.end_date)))
      .map((r) => {
        const rStart = fromDbDate(r.start_date);
        const rEnd = iso(r.end_date);
        const phase = effectivePhase(rStart, rEnd, today);
        return {
          id: r.id,
          kind: r.kind,
          startDate: rStart,
          endDate: rEnd,
          phase,
          identical: r.legal_employer_id === employerId && rStart === start && phase !== 'ENDED',
        };
      });
  }

  /** Exact duplicates: same engagement, position, program and kind, overlapping dates. */
  private async assignmentCandidates(
    tx: Tx,
    engagementId: string,
    positionId: string,
    programId: string,
    kind: Assignment['kind'],
    start: string,
    end: string | null,
    today: string,
    excludeId?: string,
  ): Promise<AssignmentCandidate[]> {
    const rows = await tx.$queryRaw<{ id: string; start_date: Date; end_date: Date | null }[]>`
      SELECT id, start_date, end_date FROM assignments
      WHERE engagement_id = ${engagementId}::uuid AND position_id = ${positionId}::uuid
        AND program_id = ${programId}::uuid AND kind = ${kind}::assignment_kind AND status = 'ACTIVE'
        AND ${excludeId ? Prisma.sql`id <> ${excludeId}::uuid` : Prisma.sql`TRUE`}
      ORDER BY start_date, id`;
    return rows
      .filter((r) => overlaps(start, end, fromDbDate(r.start_date), iso(r.end_date)))
      .map((r) => ({
        id: r.id,
        startDate: fromDbDate(r.start_date),
        endDate: iso(r.end_date),
        phase: effectivePhase(fromDbDate(r.start_date), iso(r.end_date), today),
      }));
  }

  /**
   * Program, position and work location exist and are ACTIVE (null = not checked). They are
   * locked `FOR SHARE`, so a concurrent deactivation waits and then sees the new assignment.
   */
  private async assertReferences(
    tx: Tx,
    refs: { programId: string | null; positionId: string | null; workLocationId: string | null },
  ): Promise<void> {
    const check = async (table: Prisma.Sql, id: string | null, path: string, label: string) => {
      if (id === null) return;
      const rows = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text FROM ${table} WHERE id = ${id}::uuid FOR SHARE`;
      if (!rows[0]) throw validation(path, `no ${label} with this ID`);
      if (rows[0].status !== 'ACTIVE') {
        throw new AccessRefusal('CONFLICT', `The ${label} is inactive. Choose an active ${label}.`);
      }
    };
    await check(Prisma.raw('programs'), refs.programId, 'programId', 'program');
    await check(Prisma.raw('positions'), refs.positionId, 'positionId', 'position');
    await check(
      Prisma.raw('work_locations'),
      refs.workLocationId,
      'workLocationId',
      'work location',
    );
  }

  /**
   * The Person-level read permissions (`workforce.read`, `read_minors`, `read_protected`) that
   * the actor's grants cover for this Person, evaluated with the transaction (SELF excluded).
   */
  private async personCoverage(
    auth: AuthContext,
    grants: Grants,
    personId: string,
    today: string,
    tx: Tx,
  ): Promise<Set<PermissionKey>> {
    const covered = new Set<PermissionKey>();
    const scoped = nonSelf(grants);
    for (const permission of PERSON_READ_PERMISSIONS) {
      if (
        await this.authz.grantsCover(
          scoped,
          auth,
          permission,
          { type: 'person', personId, asOf: today },
          tx,
        )
      )
        covered.add(permission);
    }
    return covered;
  }

  /**
   * Batch 2.8 review (Q4): `{coverageExtended: true, extendedPermissions}` for the audit event
   * when the change just made gave the actor coverage of the Person they did not have before
   * (a PROGRAM grant reaching a new program member, F4); otherwise nothing.
   */
  private async coverageExtension(
    auth: AuthContext,
    grants: Grants,
    personId: string,
    today: string,
    tx: Tx,
    before: Set<PermissionKey>,
  ): Promise<{ coverageExtended?: true; extendedPermissions?: PermissionKey[] }> {
    const after = await this.personCoverage(auth, grants, personId, today, tx);
    const extendedPermissions = PERSON_READ_PERMISSIONS.filter(
      (p) => after.has(p) && !before.has(p),
    );
    return extendedPermissions.length > 0 ? { coverageExtended: true, extendedPermissions } : {};
  }

  /** `assignments.manage` must cover the program (organization or PROGRAM scope, Batch 2.8). */
  private async assertProgramCovered(
    auth: AuthContext,
    grants: Grants,
    programId: string,
    operation: 'create' | 'correct' | 'transfer' | 'end' | 'cancel',
    tx: Tx,
  ): Promise<void> {
    // ORGANIZATION, or a PROGRAM grant naming this (ACTIVE) program; read under the
    // transaction's locks (ARCHITECTURE §8.5). SELF never covers a program.
    if (
      await this.authz.grantsCover(
        grants,
        auth,
        'assignments.manage',
        { type: 'program', programId },
        tx,
      )
    )
      return;
    throw new AccessRefusal(
      'FORBIDDEN',
      'You do not have permission to manage assignments in this program.',
      operation === 'transfer'
        ? {
            action: 'access.escalation_blocked',
            subject: { type: 'program', id: programId },
            details: { reason: 'cross_program_transfer' },
          }
        : {
            action: 'access.denied',
            subject: { type: 'program', id: programId },
            details: { required: ['assignments.manage'], where: `assignment:${operation}` },
          },
    );
  }

  private assertWithin(e: EngagementLock, start: string, end: string | null): void {
    const eStart = fromDbDate(e.start_date);
    const eEnd = iso(e.end_date);
    if (start < eStart) throw validation('startDate', 'must not be before the engagement starts');
    if (eEnd !== null && (end === null || end > eEnd)) {
      throw validation('endDate', `must be on or before the engagement's last day (${eEnd})`);
    }
  }

  /** The engagement's new dates must still contain all its non-cancelled assignments. */
  private async assertContains(
    tx: Tx,
    engagementId: string,
    start: string,
    end: string | null,
  ): Promise<void> {
    const outside = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments
      WHERE engagement_id = ${engagementId}::uuid AND status = 'ACTIVE'
        AND (start_date < ${start}::date
             OR (${end}::date IS NOT NULL AND (end_date IS NULL OR end_date > ${end}::date)))`;
    const n = Number(outside[0]?.n ?? 0n);
    if (n > 0) {
      throw new AccessRefusal(
        'CONFLICT',
        `${n} assignment(s) would fall outside the corrected dates. Correct or end them first.`,
      );
    }
  }

  private async reloadEngagement(tx: Tx, id: string, today: string): Promise<Engagement> {
    const [engagement] = await loadEngagements(tx, Prisma.sql`e.id = ${id}::uuid`, today, true);
    if (!engagement) throw new Error('engagement disappeared inside its transaction');
    return engagement;
  }

  private async reloadAssignment(tx: Tx, id: string, today: string): Promise<Assignment> {
    const [assignment] = await loadAssignments(tx, Prisma.sql`a.id = ${id}::uuid`, today);
    if (!assignment) throw new Error('assignment disappeared inside its transaction');
    return assignment;
  }

  private reviseEngagement(
    tx: Tx,
    auth: AuthContext,
    e: Engagement,
    person: PersonRow,
    changeKind: string,
    reason?: string,
  ): Promise<void> {
    return this.people.revise(tx, auth, {
      entityType: 'engagement',
      entityId: e.id,
      personId: person.id,
      changeKind,
      snapshot: {
        kind: e.kind,
        legalEmployerId: e.legalEmployer?.id ?? null,
        employmentCategory: e.employmentCategory,
        startDate: e.startDate,
        endDate: e.endDate,
        endReasonCategory: e.endReasonCategory,
        status: e.status,
      },
      subjectAgeProtected: person.age_protected,
      reason,
    });
  }

  private async reviseAssignment(
    tx: Tx,
    auth: AuthContext,
    a: Assignment,
    person: PersonRow,
    changeKind: string,
    reason?: string,
    recordedAt?: Date,
  ): Promise<void> {
    // Batch 4.5B-1 (Q7 requirement, AT31): the state before this change is the latest revision.
    const prior = (
      await tx.$queryRaw<{ snapshot: Record<string, unknown> }[]>`
        SELECT snapshot FROM workforce_revisions
        WHERE entity_type = 'assignment' AND entity_id = ${a.id}::uuid
        ORDER BY revision DESC LIMIT 1`
    )[0]?.snapshot;
    await this.people.revise(tx, auth, {
      entityType: 'assignment',
      entityId: a.id,
      personId: person.id,
      programId: a.program.id,
      changeKind,
      snapshot: {
        engagementId: a.engagementId,
        kind: a.kind,
        programId: a.program.id,
        positionId: a.position.id,
        workLocationId: a.workLocation?.id ?? null,
        startDate: a.startDate,
        endDate: a.endDate,
        endReasonCategory: a.endReasonCategory,
        status: a.status,
      },
      subjectAgeProtected: person.age_protected,
      reason,
      recordedAt,
    });
    await this.rederiveAssignment(tx, a, person.id, prior ?? null, recordedAt);
  }

  /**
   * Batch 4.5B-1 (OPEN-DECISIONS §0i Q7 requirement, §0j; AT31): every assignment change that
   * can alter a derived attendance day writes durable recompute requests in this transaction —
   * dates, status and context (program and position) compared with the state before. The
   * dates, status, kind and location have no effective-time history (Q7 limitation, residual
   * N-B3); the derivation reads their current values and fails safe (UNDERIVABLE) where they
   * are insufficient. The Person is locked first by every caller (forPerson), so no evidence of
   * theirs changes before this commits. Only evidence-or-projection-bearing days are requested.
   */
  private async rederiveAssignment(
    tx: Tx,
    a: Assignment,
    personId: string,
    prior: Record<string, unknown> | null,
    recordedAt?: Date,
  ): Promise<void> {
    const at = recordedAt ?? this.clock.now();
    const after = { start: a.startDate, end: a.endDate, status: a.status };
    let ranges: DateRange[];
    if (!prior) {
      // A new assignment (possibly backdated): every day it covers can change (candidates for
      // unscheduled time, ambiguity).
      ranges = [{ from: a.startDate, to: a.endDate }];
    } else {
      // A revision snapshot (written by reviseAssignment): ISO dates or null, and the status.
      const snapshot = prior as { startDate: string; endDate: string | null; status: string };
      const before = {
        start: snapshot.startDate,
        end: snapshot.endDate ?? null,
        status: snapshot.status,
      };
      const contextChanged = prior.programId !== a.program.id || prior.positionId !== a.position.id;
      const contextFrom = contextChanged
        ? (
            await tx.$queryRaw<{ d: string }[]>`
              SELECT attendance_local_date(${at}::timestamptz)::text AS d`
          )[0]!.d
        : null;
      ranges = assignmentChangeRanges(before, after, contextFrom);
    }
    if (ranges.length === 0) return;
    await requestPersonRederivation(tx, {
      personId,
      ranges,
      reason: 'ASSIGNMENT_CHANGED',
      sourceRef: a.id,
      at,
    });
  }

  /** Ids, kinds, categories and field names only (no names, contacts or free text). */
  private async auditWork(
    tx: Tx,
    auth: AuthContext,
    action: string,
    subjectType: 'engagement' | 'assignment',
    subjectId: string,
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: subjectType, id: subjectId },
        ...(reason ? { reason } : {}),
        details,
      },
      tx,
    );
  }
}

type Grants = Parameters<AuthorizationService['grantsCover']>[0];

/** Person-level read permissions whose coverage an assignment change can widen (F4). */
const PERSON_READ_PERMISSIONS: readonly PermissionKey[] = [
  'workforce.read',
  'workforce.read_minors',
  'workforce.read_protected',
];

interface AssignmentLock {
  id: string;
  engagement_id: string;
  kind: Assignment['kind'];
  position_id: string;
  program_id: string;
  work_location_id: string | null;
  start_date: Date;
  end_date: Date | null;
  duplicate_justification: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  version: number;
}

function notFound(detail: string) {
  return new AppException('NOT_FOUND', { detail });
}

function possibleDuplicate(
  subject: 'engagement' | 'assignment',
  candidates: (EngagementCandidate | AssignmentCandidate)[],
  detail: string,
) {
  return new AccessRefusal('POSSIBLE_DUPLICATE', detail, undefined, {
    duplicate: { subject, candidates, hiddenCandidates: false },
  });
}
