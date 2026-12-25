import { Injectable } from '@nestjs/common';
import {
  type CancelCoverageAssignmentRequest,
  type CoverageAssignment,
  coverageAssignmentSchema,
  type CoverageBoardQuery,
  type CoverageBoardResponse,
  type CoverageCandidatesQuery,
  type CoverageCandidatesResponse,
  type CoverageInterval,
  type CoverageRequirement,
  coverageRequirementSchema,
  type CoverageWarningCode,
  type CreateCoverageAssignmentRequest,
  type CreateCoverageRequirementRequest,
  type ReleaseCoverageAssignmentRequest,
  type ReleaseCoverageRequirementRequest,
  SCHEDULE_MAX_RANGE_DAYS,
  type StageCoverageAssignmentRequest,
  type WithdrawCoverageRequirementRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type UndeliverableReason,
  undeliverableList,
  undeliverableOf,
  visiblePeople,
} from '../notifications/notices.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertReaches, type Coverage, coverageFor, nonSelf } from '../workforce/scope-coverage.js';
import {
  fillStatus,
  type Interval,
  localTimeOf,
  placeWithinDuty,
  subtract,
} from './coverage-intervals.js';
import {
  assessSubstitutes,
  dutyFacts,
  type DutyFacts,
  eligibilityView,
  type SubstituteAssessment,
  type SubstituteConflicts,
  substituteConflicts,
  substituteFacts,
  type SubstituteFacts,
} from './coverage-substitute.js';
import {
  type BusyDisclosureView,
  BusyTally,
  hiddenCommitments,
  recordBusyDisclosure,
} from './busy-disclosure.js';
import { enforcementActive } from './eligibility.js';
import {
  type ScheduleAccess,
  scheduleAccess,
  scheduleVisibleSql,
  scheduleWorkingSql,
} from './scheduling-access.js';
import { mapScheduleDatabaseErrors } from './scheduling.service.js';
import { slotNeedsOrganizationSql } from './slot-management.js';
import { uuid7 } from './uuid7.js';
import { daysBetween } from './wall-time.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

/** D-5: who receives a detailed coverage view, and where its BUSY read audit is written. */
interface BusyAudit {
  readonly auth: AuthContext;
  readonly tx: Tx;
  readonly view: BusyDisclosureView;
  readonly context: Record<string, string>;
  /** The one coverage a coverage response returns (the others are computed, not returned). */
  readonly onlyCoverageId?: string;
}

const NOT_FOUND_DUTY = 'No duty with this ID.';
const NOT_FOUND_REQUEST = 'No coverage request with this ID.';
const NOT_FOUND_COVERAGE = 'No coverage with this ID.';
const NOT_FOUND_ASSIGNMENT = 'No assignment with this ID.';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE = 'The record was changed by someone else. Reload it and try again.';
const STARTED = 'This interval has already started; coverage for it cannot be changed.';

/** A duty as the coverage paths need it. */
interface DutyRow {
  id: string;
  assignment_id: string;
  person_id: string;
  program_id: string;
  position_id: string;
  slot_id: string | null;
  slot_management: string | null;
  local_date: Date;
  start_at: Date;
  end_at: Date;
  status: 'DRAFT' | 'PUBLISHED' | 'CANCELLED';
  published_live: boolean;
  published_start_at: Date | null;
  published_end_at: Date | null;
  label: string | null;
}

export interface RequirementRow {
  id: string;
  occurrence_id: string;
  program_id: string;
  holder_assignment_id: string;
  holder_person_id: string;
  start_at: Date;
  end_at: Date;
  reason_category: string;
  release_state: string;
  self_prepared: boolean;
  revision: number;
  published_revision: number | null;
  published_release_state: string | null;
  published_start_at: Date | null;
  published_end_at: Date | null;
  version: number;
}

export interface CoverageRow {
  id: string;
  requirement_id: string;
  occurrence_id: string;
  program_id: string;
  holder_person_id: string;
  substitute_assignment_id: string;
  substitute_person_id: string;
  start_at: Date;
  end_at: Date;
  pay_arrangement: string;
  status: string;
  published_status: string | null;
  revision: number;
  published_revision: number | null;
  self_prepared: boolean;
  version: number;
}

/** Everything a coverage mutation has decided under its locks. */
interface Ctx {
  readonly tx: Tx;
  readonly auth: AuthContext;
  readonly acc: ScheduleAccess;
  readonly terms: Coverage;
  /** Batch 3.5 (P35-9): organization-wide `users.read` (undeliverable reasons). */
  readonly usersRead: boolean;
  readonly now: Date;
  readonly today: string;
  readonly timeZone: string;
  readonly actorPersonId: string | null;
  readonly duty: DutyRow;
  /** Persons locked FOR UPDATE in this transaction. */
  readonly locked: ReadonlySet<string>;
}

const iv = (start: Date, end: Date): Interval => ({ start: start.getTime(), end: end.getTime() });

/**
 * Supply coverage (Phase 3, Batch 3.4B; ARCHITECTURE §4.3–4.5, §6; R2, R4, R6, R12; S12–S15,
 * S20, S22, S28, S42; Q2–Q4). Contract reconciliation: docs/phase-3/BATCH-3.4B-NOTES.md §2.
 *
 * **Writes** run through {@link AccessMutations} with the SHARED access lock (grants and
 * session re-read in the transaction). Lock order (the schedule order, ARCHITECTURE §10): the
 * Persons involved (holder and substitutes) `FOR UPDATE`, ascending; then the request; then its
 * coverage (ascending). Holding the holder's Person lock serializes every change to the duty,
 * its requests and coverage, and the publication of any of them. The database's deferred
 * exclusion constraints and constraint triggers (I3–I6, R12 states) are the backstop at commit.
 *
 * **Access.** Working access to the duty (`schedules.manage` covering its assignment,
 * `workforce.read` covering its Person, age protection), as for duty edits; organization-managed
 * slot duties need organization scope (R-M3). Coverage also needs working access to the
 * substitute's assignment (PERMISSIONS §5). The holder or the substitute may prepare (R6, marked
 * `self_prepared`); releasing a request, reinstating the holder and releasing confirmed coverage
 * are decisions an involved person never makes (`403`, audited `own_schedule`).
 *
 * **Nothing here publishes.** Requests and coverage become effective only through a publication
 * (`PublicationService`), which re-checks everything under its own locks.
 */
@Injectable()
export class CoverageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  private static async actorPerson(reader: Reader, userId: string): Promise<string | null> {
    const rows = await reader.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${userId}::uuid`;
    return rows[0]?.person_id ?? null;
  }

  private static async loadDuty(reader: Reader, id: string): Promise<DutyRow | null> {
    const rows = await reader.$queryRaw<DutyRow[]>`
      SELECT o.id, o.assignment_id, o.person_id, o.program_id, o.position_id, o.slot_id,
             -- Batch 4.5B-1 (PB11): ORGANIZATION when the working OR the published management
             -- is (an inconsistent published state fails closed), for the permission checks.
             CASE WHEN o.slot_id IS NULL THEN NULL
                  WHEN ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'), { failClosed: true })}
                  THEN 'ORGANIZATION' ELSE 'PROGRAM' END AS slot_management,
             o.local_date, o.start_at, o.end_at,
             o.status::text AS status, o.published_live, o.published_start_at,
             o.published_end_at, o.label
      FROM shift_occurrences o
      WHERE o.id = ${id}::uuid`;
    return rows[0] ?? null;
  }

  /**
   * A coverage mutation on one duty: shared access lock, fresh grants, the Persons locked
   * (ascending), then the duty re-read and the caller's working access to it checked. A missing
   * or hidden duty is `404`; a visible one the caller cannot manage is `403` (audited).
   */
  private withDuty<T>(
    auth: AuthContext,
    occurrenceId: string,
    persons: readonly string[],
    work: (ctx: Ctx) => Promise<T>,
    notFound = NOT_FOUND_DUTY,
  ): Promise<T> {
    return mapScheduleDatabaseErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const acc = await scheduleAccess(tx, auth, grants);
          assertReaches(acc.manage, 'schedules.manage', 'transaction');
          const timeZone = await this.timeZone(tx);
          const now = this.clock.now();
          const today = localDate(now, timeZone);
          const holder = await tx.$queryRaw<{ person_id: string }[]>`
            SELECT person_id FROM shift_occurrences WHERE id = ${occurrenceId}::uuid`;
          const holderPerson = holder[0]?.person_id;
          if (!holderPerson) throw new AccessRefusal('NOT_FOUND', notFound);
          const ids = [...new Set([holderPerson, ...persons])].sort();
          const lockedRows = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM persons WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
          const flags = await tx.$queryRaw<{ visible: boolean; working: boolean }[]>`
            SELECT ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} AS visible,
                   ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')} AS working
            FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
            WHERE o.id = ${occurrenceId}::uuid`;
          const f = flags[0];
          if (!f || (!f.visible && !f.working)) {
            throw new AccessRefusal('NOT_FOUND', notFound);
          }
          if (!f.working) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'You can view this duty but not manage its coverage.',
              {
                action: 'access.denied',
                subject: { type: 'shift_occurrence', id: occurrenceId },
                details: {
                  required: ['schedules.manage', 'workforce.read'],
                  where: 'coverage:duty',
                },
              },
            );
          }
          const duty = await CoverageService.loadDuty(tx, occurrenceId);
          if (!duty) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_DUTY);
          if (
            duty.slot_management === 'ORGANIZATION' &&
            !(acc.manage.org && acc.workforceRead.org)
          ) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'This duty belongs to an organization-managed slot: only an organization-wide schedule manager can arrange its coverage.',
              {
                action: 'access.denied',
                subject: { type: 'shift_occurrence', id: occurrenceId },
                details: {
                  required: ['schedules.manage', 'workforce.read'],
                  where: 'coverage:organization_managed_slot',
                },
              },
            );
          }
          const termsCov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
            'schedules.read_coverage_terms',
          ]);
          return work({
            tx,
            auth,
            acc,
            terms: termsCov['schedules.read_coverage_terms'],
            usersRead: await this.authz.grantsCover(
              grants,
              auth,
              'users.read',
              ORGANIZATION_TARGET,
            ),
            now,
            today,
            timeZone,
            actorPersonId: await CoverageService.actorPerson(tx, auth.user.id),
            duty,
            locked: new Set(lockedRows.map((r) => r.id)),
          });
        },
        { lock: 'shared' },
      ),
    );
  }

  /** An involved person never decides (R6): release, reinstatement, coverage release. */
  private static assertNotInvolved(
    ctx: Ctx,
    persons: readonly string[],
    subject: { type: string; id: string },
    where: string,
  ): void {
    if (ctx.actorPersonId !== null && persons.includes(ctx.actorPersonId)) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You are involved in this coverage. Another person must make this decision.',
        {
          action: 'access.denied',
          subject,
          details: { required: ['schedules.manage'], where, reason: 'own_schedule' },
        },
      );
    }
  }

  private static assertNotStarted(ctx: Ctx, startAt: Date): void {
    if (startAt <= ctx.now) throw new AccessRefusal('OCCURRENCE_STARTED', STARTED);
  }

  private static validation(path: string, message: string): AccessRefusal {
    return new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
      errors: [{ location: 'body', path, code: 'custom', message }],
    });
  }

  private static async lockRequirement(ctx: Ctx, id: string): Promise<RequirementRow> {
    const rows = await ctx.tx.$queryRaw<RequirementRow[]>`
      SELECT id, occurrence_id, program_id, holder_assignment_id, holder_person_id, start_at,
             end_at, reason_category::text AS reason_category,
             release_state::text AS release_state, self_prepared, revision, published_revision,
             published_release_state::text AS published_release_state, published_start_at,
             published_end_at, version
      FROM coverage_requirements WHERE id = ${id}::uuid FOR UPDATE`;
    const q = rows[0];
    if (!q || q.occurrence_id !== ctx.duty.id) {
      throw new AccessRefusal('NOT_FOUND', NOT_FOUND_REQUEST);
    }
    return q;
  }

  private static async lockCoverage(ctx: Ctx, where: Prisma.Sql): Promise<CoverageRow[]> {
    return ctx.tx.$queryRaw<CoverageRow[]>`
      SELECT id, requirement_id, occurrence_id, program_id, holder_person_id,
             substitute_assignment_id, substitute_person_id, start_at, end_at,
             pay_arrangement::text AS pay_arrangement, status::text AS status,
             published_status::text AS published_status, revision, published_revision,
             self_prepared, version
      FROM coverage_assignments WHERE ${where} ORDER BY id FOR UPDATE`;
  }

  /** Writes a request revision snapshot from the row as it now stands. */
  private static async requirementRevision(
    ctx: Ctx,
    id: string,
    reason: string,
    note: string | null,
  ): Promise<void> {
    const correlationId = getRequestContext()?.correlationId ?? null;
    await ctx.tx.$executeRaw`
      INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
        start_at, end_at, reason_category, reason_note, release_state, self_prepared,
        change_reason, change_note, actor_user_id, correlation_id)
      SELECT id, revision, occurrence_id, start_at, end_at, reason_category, reason_note,
             release_state, self_prepared, ${reason}::coverage_change_reason, ${note},
             ${ctx.auth.user.id}::uuid, ${correlationId}
      FROM coverage_requirements WHERE id = ${id}::uuid`;
  }

  /** Writes a coverage revision snapshot from the row as it now stands. */
  static async coverageRevision(
    tx: Tx,
    actorUserId: string,
    ids: readonly string[],
    reason: string,
    note: string | null,
  ): Promise<void> {
    if (ids.length === 0) return;
    const correlationId = getRequestContext()?.correlationId ?? null;
    await tx.$executeRaw`
      INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
        substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
        status, self_prepared, released_reason_category, change_reason, change_note,
        actor_user_id, correlation_id)
      SELECT id, revision, requirement_id, substitute_assignment_id, substitute_person_id,
             start_at, end_at, pay_arrangement, status, self_prepared, released_reason_category,
             ${reason}::coverage_change_reason, ${note}, ${actorUserId}::uuid, ${correlationId}
      FROM coverage_assignments WHERE id = ANY(${[...ids]}::uuid[])`;
  }

  private async auditCoverage(
    ctx: Ctx,
    action: string,
    subject: { type: 'coverage_requirement' | 'coverage_assignment'; id: string },
    reason: string | undefined | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: ctx.auth.user.id },
        subject,
        // Security review M2: the audit reason is redacted and bounded like the stored note.
        ...(reason ? { reason: redactFreeText(reason).slice(0, 500) } : {}),
        details: {
          occurrenceId: ctx.duty.id,
          programId: ctx.duty.program_id,
          ...details,
        },
      },
      ctx.tx,
    );
  }

  /** Places local times inside the duty's working interval (400 when they do not fit). */
  private static place(
    ctx: Ctx,
    start: string | undefined,
    end: string | undefined,
    within: Interval,
    what: string,
  ): Interval {
    if (start === undefined || end === undefined) return within;
    const placed = placeWithinDuty(
      {
        localDate: fromDbDate(ctx.duty.local_date),
        startAt: ctx.duty.start_at,
        endAt: ctx.duty.end_at,
      },
      start,
      end,
      ctx.timeZone,
    );
    if (!placed || placed.start < within.start || placed.end > within.end) {
      throw CoverageService.validation('localStartTime', `the interval must lie within ${what}`);
    }
    return placed;
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /** `POST /schedules/occurrences/:id/coverage-requirements` (§4, §10.2). */
  createRequirement(
    auth: AuthContext,
    occurrenceId: string,
    input: CreateCoverageRequirementRequest,
    key: string | null,
  ): Promise<IdempotentResult<CoverageRequirement>> {
    return this.withDuty(auth, occurrenceId, [], (ctx) =>
      this.idempotency.run(
        ctx.tx,
        {
          actorUserId: auth.user.id,
          key,
          scope: 'POST /schedules/occurrences/:id/coverage-requirements',
          body: { occurrenceId, ...input },
        },
        (stored) => coverageRequirementSchema.parse(stored),
        async () => {
          const d = ctx.duty;
          if (d.status === 'CANCELLED') {
            throw new AccessRefusal('CONFLICT', 'This duty is cancelled; it needs no coverage.');
          }
          const self = ctx.actorPersonId === d.person_id;
          if (input.releaseState === 'RELEASED') {
            CoverageService.assertNotInvolved(
              ctx,
              [d.person_id],
              { type: 'shift_occurrence', id: d.id },
              'coverage:release_own',
            );
          }
          const interval = CoverageService.place(
            ctx,
            input.localStartTime,
            input.localEndTime,
            iv(d.start_at, d.end_at),
            'the duty',
          );
          CoverageService.assertNotStarted(ctx, new Date(interval.start));
          const clash = await ctx.tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM coverage_requirements
            WHERE occurrence_id = ${d.id}::uuid AND release_state IN ('EXPLORING', 'RELEASED')
              AND tstzrange(start_at, end_at, '[)')
                  && tstzrange(${new Date(interval.start)}::timestamptz, ${new Date(interval.end)}::timestamptz, '[)')
            LIMIT 1`;
          if (clash.length > 0) {
            throw new AccessRefusal(
              'CONFLICT',
              'Another coverage request on this duty already includes part of this interval.',
            );
          }
          const id = uuid7();
          const note = input.note ? redactFreeText(input.note).slice(0, 300) : null;
          await ctx.tx.$executeRaw`
            INSERT INTO coverage_requirements (id, occurrence_id, program_id,
              holder_assignment_id, holder_person_id, start_at, end_at, reason_category,
              reason_note, release_state, self_prepared, created_by_id, updated_by_id)
            VALUES (${id}::uuid, ${d.id}::uuid, ${d.program_id}::uuid, ${d.assignment_id}::uuid,
                    ${d.person_id}::uuid, ${new Date(interval.start)}::timestamptz,
                    ${new Date(interval.end)}::timestamptz,
                    ${input.reasonCategory}::coverage_reason_category, ${note},
                    ${input.releaseState}::coverage_release_state, ${self},
                    ${auth.user.id}::uuid, ${auth.user.id}::uuid)`;
          await CoverageService.requirementRevision(ctx, id, 'CREATED', null);
          await this.auditCoverage(
            ctx,
            'coverage.requested',
            { type: 'coverage_requirement', id },
            input.note,
            {
              releaseState: input.releaseState,
              reasonCategory: input.reasonCategory,
              startAt: new Date(interval.start).toISOString(),
              endAt: new Date(interval.end).toISOString(),
              selfPrepared: self,
            },
          );
          const [view] = await this.views(
            ctx.tx,
            ctx,
            [id],
            true,
            CoverageService.busyAudit(ctx, 'coverage_request', { requirementId: id }),
          );
          if (!view) throw new Error('coverage request not created');
          return { status: 201, body: view };
        },
      ),
    );
  }

  /** Request routes: a missing request and a hidden one are the same 404 (review L3). */
  private withRequest<T>(auth: AuthContext, occurrenceId: string, work: (ctx: Ctx) => Promise<T>) {
    return this.withDuty(auth, occurrenceId, [], work, NOT_FOUND_REQUEST);
  }

  /** Coverage routes: a missing coverage and a hidden one are the same 404 (review L3). */
  private withCoverage<T>(
    auth: AuthContext,
    c: { occurrence_id: string; substitute_person_id: string },
    work: (ctx: Ctx) => Promise<T>,
  ) {
    return this.withDuty(auth, c.occurrence_id, [c.substitute_person_id], work, NOT_FOUND_COVERAGE);
  }

  private async requirementDuty(id: string): Promise<string> {
    const rows = await this.prisma.$queryRaw<{ occurrence_id: string }[]>`
      SELECT occurrence_id FROM coverage_requirements WHERE id = ${id}::uuid`;
    // Security review L3: a missing request and a request on a hidden duty are the same 404.
    return rows[0]?.occurrence_id ?? NIL_UUID;
  }

  /** `POST /schedules/coverage-requirements/:id/release` (§10.2): EXPLORING → RELEASED. */
  async releaseRequirement(
    auth: AuthContext,
    id: string,
    input: ReleaseCoverageRequirementRequest,
  ): Promise<CoverageRequirement> {
    return this.withRequest(auth, await this.requirementDuty(id), async (ctx) => {
      const q = await CoverageService.lockRequirement(ctx, id);
      if (q.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (q.release_state !== 'EXPLORING') {
        throw new AccessRefusal('CONFLICT', 'Only an exploring request can be released.');
      }
      CoverageService.assertNotInvolved(
        ctx,
        [q.holder_person_id],
        { type: 'coverage_requirement', id },
        'coverage:release_own',
      );
      CoverageService.assertNotStarted(ctx, q.start_at);
      const note = input.note ? redactFreeText(input.note).slice(0, 300) : null;
      await ctx.tx.$executeRaw`
        UPDATE coverage_requirements SET release_state = 'RELEASED',
          reason_category = ${input.reasonCategory}::coverage_reason_category,
          reason_note = ${note}, self_prepared = false, revision = revision + 1,
          version = version + 1, updated_by_id = ${auth.user.id}::uuid,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}::uuid`;
      await CoverageService.requirementRevision(ctx, id, 'RELEASED', null);
      await this.auditCoverage(
        ctx,
        'coverage.request_released',
        { type: 'coverage_requirement', id },
        input.note,
        {
          reasonCategory: input.reasonCategory,
        },
      );
      const [view] = await this.views(
        ctx.tx,
        ctx,
        [id],
        true,
        CoverageService.busyAudit(ctx, 'coverage_request', { requirementId: id }),
      );
      if (!view) throw new Error('coverage request missing');
      return view;
    });
  }

  /**
   * `POST …/withdraw` (§10.2) and its alias `…/cancel` (P34B-2). EXPLORING: immediate (its
   * PROPOSED candidates are cancelled). A never-published RELEASED request: immediate (P34B-3),
   * refused while DRAFT coverage exists. A published RELEASED request: "reinstate the holder",
   * pending until published, refused while any coverage is DRAFT or CONFIRMED (R12.2).
   */
  async withdrawRequirement(
    auth: AuthContext,
    id: string,
    input: WithdrawCoverageRequirementRequest,
    via: 'withdraw' | 'cancel',
  ): Promise<CoverageRequirement> {
    return this.withRequest(auth, await this.requirementDuty(id), async (ctx) => {
      const q = await CoverageService.lockRequirement(ctx, id);
      if (q.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (q.release_state !== 'EXPLORING' && q.release_state !== 'RELEASED') {
        throw new AccessRefusal('CONFLICT', 'This request is no longer open.');
      }
      const coverage = await CoverageService.lockCoverage(
        ctx,
        Prisma.sql`requirement_id = ${id}::uuid`,
      );
      const reinstate = q.release_state === 'RELEASED' && q.published_revision !== null;
      if (q.release_state === 'RELEASED') {
        CoverageService.assertNotInvolved(
          ctx,
          [q.holder_person_id],
          { type: 'coverage_requirement', id },
          'coverage:reinstate_own',
        );
        if (coverage.some((c) => c.status === 'DRAFT' || c.status === 'CONFIRMED')) {
          throw new AccessRefusal(
            'CONFLICT',
            reinstate
              ? 'Confirmed or draft coverage remains. Release or cancel it first; the holder is never reinstated automatically.'
              : 'Draft coverage remains. Cancel it first.',
          );
        }
        if (reinstate) CoverageService.assertNotStarted(ctx, q.start_at);
      }
      const proposed = coverage.filter((c) => c.status === 'PROPOSED').map((c) => c.id);
      const note = redactFreeText(input.reason).slice(0, 500);
      if (proposed.length > 0) {
        await ctx.tx.$executeRaw`
          UPDATE coverage_assignments SET status = 'CANCELLED', revision = revision + 1,
            version = version + 1, updated_by_id = ${auth.user.id}::uuid,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ANY(${proposed}::uuid[])`;
        await CoverageService.coverageRevision(ctx.tx, auth.user.id, proposed, 'CANCELLED', note);
      }
      await ctx.tx.$executeRaw`
        UPDATE coverage_requirements SET release_state = 'WITHDRAWN',
          self_prepared = ${ctx.actorPersonId === q.holder_person_id}, revision = revision + 1,
          version = version + 1, updated_by_id = ${auth.user.id}::uuid,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}::uuid`;
      await CoverageService.requirementRevision(
        ctx,
        id,
        reinstate ? 'REINSTATED' : 'WITHDRAWN',
        note,
      );
      await this.auditCoverage(
        ctx,
        'coverage.withdrawn',
        { type: 'coverage_requirement', id },
        input.reason,
        {
          via,
          from: q.release_state,
          reinstatesHolder: reinstate,
          pendingPublication: reinstate,
          proposedCancelled: proposed.length,
        },
      );
      const [view] = await this.views(
        ctx.tx,
        ctx,
        [id],
        true,
        CoverageService.busyAudit(ctx, 'coverage_request', { requirementId: id }),
      );
      if (!view) throw new Error('coverage request missing');
      return view;
    });
  }

  // -------------------------------------------------------------------------
  // Coverage assignments
  // -------------------------------------------------------------------------

  /** The substitute assignment, with the caller's working access to it (PERMISSIONS §5). */
  private static async substituteAccess(ctx: Ctx, assignmentId: string): Promise<SubstituteFacts> {
    const rows = await ctx.tx.$queryRaw<
      { person_id: string; visible: boolean; working: boolean }[]
    >`
      SELECT a.person_id, ${scheduleVisibleSql(ctx.acc, 'a', ctx.today)} AS visible,
             ${scheduleWorkingSql(ctx.acc, 'a', ctx.today)} AS working
      FROM assignments a WHERE a.id = ${assignmentId}::uuid FOR SHARE`;
    const a = rows[0];
    if (!a || (!a.visible && !a.working)) {
      throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
    }
    if (!a.working) {
      throw new AccessRefusal('FORBIDDEN', 'You cannot schedule this person as a substitute.', {
        action: 'access.denied',
        subject: { type: 'assignment', id: assignmentId },
        details: {
          required: ['schedules.manage', 'workforce.read'],
          where: 'coverage:substitute',
          reason: 'cross_program_coverage',
        },
      });
    }
    if (!ctx.locked.has(a.person_id)) {
      throw new AccessRefusal(
        'CONFLICT',
        'The schedule changed at the same time. Reload and try again.',
      );
    }
    const facts = (await substituteFacts(ctx.tx, [assignmentId])).get(assignmentId);
    if (!facts) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
    return facts;
  }

  /**
   * The substitute's assessment, refusals (`422 NOT_ELIGIBLE`, never overridable) and the
   * acknowledgement of warnings (`409 WARNINGS_UNACKNOWLEDGED`; a reason is required, P34A-16).
   */
  private static async gate(
    ctx: Ctx,
    sub: SubstituteFacts,
    acknowledge: readonly CoverageWarningCode[] | undefined,
    reason: string | undefined,
  ): Promise<{ assessment: SubstituteAssessment; active: boolean; facts: DutyFacts }> {
    const facts = await dutyFacts(ctx.tx, ctx.duty.id);
    if (!facts) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_DUTY);
    const active = await enforcementActive(ctx.tx);
    const assessment = (await assessSubstitutes(ctx.tx, facts, [sub], active)).get(
      sub.assignmentId,
    );
    if (!assessment) throw new Error('substitute not assessed');
    if (assessment.refusals.length > 0) {
      throw new AccessRefusal(
        'NOT_ELIGIBLE',
        'This person cannot cover this duty. The listed rules cannot be overridden.',
        {
          action: 'coverage.refused',
          subject: { type: 'shift_occurrence', id: ctx.duty.id },
          details: { substituteAssignmentId: sub.assignmentId, refusals: assessment.refusals },
        },
        {
          schedule: {
            coverageRefusals: assessment.refusals,
            eligibilityFindings: assessment.findings,
          },
        },
      );
    }
    const acknowledged = new Set(acknowledge ?? []);
    const missing = assessment.warnings.filter((w) => !acknowledged.has(w));
    if (missing.length > 0) {
      throw new AccessRefusal(
        'WARNINGS_UNACKNOWLEDGED',
        'Acknowledge the listed warnings (acknowledgeWarnings) with a reason and try again. Nothing was changed.',
        undefined,
        { schedule: { coverageWarnings: missing, eligibilityFindings: assessment.findings } },
      );
    }
    if (assessment.warnings.length > 0 && !reason) {
      throw CoverageService.validation(
        'eligibilityAcknowledgementReason',
        'is required when warnings are acknowledged',
      );
    }
    return { assessment, active, facts };
  }

  /** I4/I5 pre-checks for DRAFT coverage (the database is the backstop). */
  private static async assertBookable(
    ctx: Ctx,
    requirementId: string,
    sub: SubstituteFacts,
    interval: Interval,
    exclude: string | null,
  ): Promise<void> {
    const s = new Date(interval.start);
    const e = new Date(interval.end);
    const rows = await ctx.tx.$queryRaw<{ what: string }[]>`
      SELECT 'request' AS what FROM coverage_assignments
      WHERE requirement_id = ${requirementId}::uuid AND status IN ('DRAFT', 'CONFIRMED')
        AND id IS DISTINCT FROM ${exclude}::uuid
        AND tstzrange(start_at, end_at, '[)') && tstzrange(${s}::timestamptz, ${e}::timestamptz, '[)')
      UNION ALL
      SELECT 'substitute' FROM coverage_assignments
      WHERE substitute_assignment_id = ${sub.assignmentId}::uuid AND status IN ('DRAFT', 'CONFIRMED')
        AND id IS DISTINCT FROM ${exclude}::uuid
        AND tstzrange(start_at, end_at, '[)') && tstzrange(${s}::timestamptz, ${e}::timestamptz, '[)')
      UNION ALL
      SELECT 'duty' FROM shift_occurrences
      WHERE assignment_id = ${sub.assignmentId}::uuid AND status <> 'CANCELLED'
        AND tstzrange(start_at, end_at, '[)') && tstzrange(${s}::timestamptz, ${e}::timestamptz, '[)')
      LIMIT 1`;
    const what = rows[0]?.what;
    if (what === 'request') {
      throw new AccessRefusal(
        'CONFLICT',
        'Part of this interval already has draft or confirmed coverage.',
      );
    }
    if (what) {
      throw new AccessRefusal(
        'CONFLICT',
        'This substitute assignment is already busy at that time (its own duty or other coverage).',
      );
    }
  }

  private async coverageAccessPersons(requirementId: string, assignmentId: string) {
    const rows = await this.prisma.$queryRaw<{ occurrence_id: string; person_id: string | null }[]>`
      SELECT q.occurrence_id, (SELECT person_id FROM assignments WHERE id = ${assignmentId}::uuid) AS person_id
      FROM coverage_requirements q WHERE q.id = ${requirementId}::uuid`;
    // Review L3: decided after the duty's reach check (withDuty, substituteAccess), never here.
    const r = rows[0];
    return { occurrenceId: r?.occurrence_id ?? NIL_UUID, personId: r?.person_id ?? null };
  }

  /** `POST /schedules/coverage-requirements/:id/assignments` (§4, §10.2). */
  async createCoverage(
    auth: AuthContext,
    requirementId: string,
    input: CreateCoverageAssignmentRequest,
    key: string | null,
  ): Promise<IdempotentResult<CoverageAssignment>> {
    const who = await this.coverageAccessPersons(requirementId, input.substituteAssignmentId);
    return this.withDuty(
      auth,
      who.occurrenceId,
      who.personId ? [who.personId] : [],
      (ctx) =>
        this.idempotency.run(
          ctx.tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: 'POST /schedules/coverage-requirements/:id/assignments',
            body: { requirementId, ...input },
          },
          (stored) => coverageAssignmentSchema.parse(stored),
          async () => {
            const q = await CoverageService.lockRequirement(ctx, requirementId);
            if (q.release_state !== 'EXPLORING' && q.release_state !== 'RELEASED') {
              throw new AccessRefusal('CONFLICT', 'This request is no longer open.');
            }
            const status = input.status ?? (q.release_state === 'RELEASED' ? 'DRAFT' : 'PROPOSED');
            if (status === 'DRAFT' && q.release_state !== 'RELEASED') {
              throw new AccessRefusal(
                'CONFLICT',
                'Draft coverage needs a released request (R12). Propose the candidate, or release the request first.',
              );
            }
            const sub = await CoverageService.substituteAccess(ctx, input.substituteAssignmentId);
            const interval = CoverageService.place(
              ctx,
              input.localStartTime,
              input.localEndTime,
              iv(q.start_at, q.end_at),
              'the request',
            );
            CoverageService.assertNotStarted(ctx, new Date(interval.start));
            const { assessment } = await CoverageService.gate(
              ctx,
              sub,
              input.acknowledgeWarnings,
              input.eligibilityAcknowledgementReason,
            );
            if (status === 'DRAFT') {
              await CoverageService.assertBookable(ctx, requirementId, sub, interval, null);
            }
            const id = uuid7();
            const self =
              ctx.actorPersonId !== null &&
              [q.holder_person_id, sub.personId].includes(ctx.actorPersonId);
            const reason = input.eligibilityAcknowledgementReason
              ? redactFreeText(input.eligibilityAcknowledgementReason).slice(0, 500)
              : null;
            const acknowledged = assessment.warnings;
            await ctx.tx.$executeRaw`
            INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
              holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
              pay_arrangement, status, acknowledged_warnings, acknowledgement_reason,
              self_prepared, created_by_id, updated_by_id)
            VALUES (${id}::uuid, ${requirementId}::uuid, ${ctx.duty.id}::uuid,
                    ${ctx.duty.program_id}::uuid, ${q.holder_person_id}::uuid,
                    ${sub.assignmentId}::uuid, ${sub.personId}::uuid,
                    ${new Date(interval.start)}::timestamptz, ${new Date(interval.end)}::timestamptz,
                    ${input.payArrangement}::coverage_pay_arrangement,
                    ${status}::coverage_assignment_status, ${[...acknowledged]}::text[],
                    ${acknowledged.length > 0 ? reason : null}, ${self},
                    ${auth.user.id}::uuid, ${auth.user.id}::uuid)`;
            await CoverageService.coverageRevision(ctx.tx, auth.user.id, [id], 'CREATED', null);
            await this.auditCoverage(
              ctx,
              'coverage.assigned',
              { type: 'coverage_assignment', id },
              acknowledged.length > 0 ? input.eligibilityAcknowledgementReason : null,
              {
                requirementId,
                substituteAssignmentId: sub.assignmentId,
                status,
                startAt: new Date(interval.start).toISOString(),
                endAt: new Date(interval.end).toISOString(),
                warningsAcknowledged: acknowledged,
                selfPrepared: self,
              },
            );
            const view = await this.coverageView(ctx, requirementId, id);
            return { status: 201, body: view };
          },
        ),
      NOT_FOUND_REQUEST,
    );
  }

  private async coverageDuty(id: string) {
    const rows = await this.prisma.$queryRaw<
      { occurrence_id: string; substitute_person_id: string; requirement_id: string }[]
    >`
      SELECT occurrence_id, substitute_person_id, requirement_id
      FROM coverage_assignments WHERE id = ${id}::uuid`;
    return (
      rows[0] ?? {
        occurrence_id: NIL_UUID,
        substitute_person_id: NIL_UUID,
        requirement_id: NIL_UUID,
      }
    );
  }

  private static async lockOneCoverage(ctx: Ctx, id: string): Promise<CoverageRow> {
    const [c] = await CoverageService.lockCoverage(ctx, Prisma.sql`id = ${id}::uuid`);
    if (!c || c.occurrence_id !== ctx.duty.id) {
      throw new AccessRefusal('NOT_FOUND', NOT_FOUND_COVERAGE);
    }
    return c;
  }

  /**
   * Q2: `POST /schedules/coverage-assignments/:id/stage`: PROPOSED → DRAFT. Needs a working
   * RELEASED request; re-runs the substitute's access, eligibility and the I4/I5 checks now
   * (nothing decided when it was proposed is reused). Never confirms.
   */
  async stage(
    auth: AuthContext,
    id: string,
    input: StageCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    const c0 = await this.coverageDuty(id);
    return this.withCoverage(auth, c0, async (ctx) => {
      const q = await CoverageService.lockRequirement(ctx, c0.requirement_id);
      const c = await CoverageService.lockOneCoverage(ctx, id);
      if (c.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (c.status !== 'PROPOSED') {
        throw new AccessRefusal('CONFLICT', 'Only proposed coverage can be staged.');
      }
      if (q.release_state !== 'RELEASED') {
        throw new AccessRefusal(
          'CONFLICT',
          'The request must be released before coverage can be staged for confirmation (R12).',
        );
      }
      CoverageService.assertNotStarted(ctx, c.start_at);
      const sub = await CoverageService.substituteAccess(ctx, c.substitute_assignment_id);
      const { assessment } = await CoverageService.gate(
        ctx,
        sub,
        input.acknowledgeWarnings,
        input.eligibilityAcknowledgementReason,
      );
      await CoverageService.assertBookable(ctx, q.id, sub, iv(c.start_at, c.end_at), c.id);
      const self =
        ctx.actorPersonId !== null &&
        [q.holder_person_id, sub.personId].includes(ctx.actorPersonId);
      const reason = input.eligibilityAcknowledgementReason
        ? redactFreeText(input.eligibilityAcknowledgementReason).slice(0, 500)
        : null;
      await ctx.tx.$executeRaw`
        UPDATE coverage_assignments SET status = 'DRAFT', self_prepared = ${self},
          acknowledged_warnings = ${[...assessment.warnings]}::text[],
          acknowledgement_reason = ${assessment.warnings.length > 0 ? reason : null},
          revision = revision + 1, version = version + 1,
          updated_by_id = ${auth.user.id}::uuid, updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}::uuid`;
      await CoverageService.coverageRevision(ctx.tx, auth.user.id, [id], 'STAGED', null);
      await this.auditCoverage(
        ctx,
        'coverage.staged',
        { type: 'coverage_assignment', id },
        assessment.warnings.length > 0 ? input.eligibilityAcknowledgementReason : null,
        { requirementId: q.id, warningsAcknowledged: assessment.warnings, selfPrepared: self },
      );
      return this.coverageView(ctx, q.id, id);
    });
  }

  /**
   * Q4: `POST /schedules/coverage-assignments/:id/release`: CONFIRMED → RELEASED, staged until
   * published. The holder stays released; the interval reopens as uncovered once published.
   */
  async releaseCoverage(
    auth: AuthContext,
    id: string,
    input: ReleaseCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    const c0 = await this.coverageDuty(id);
    return this.withCoverage(auth, c0, async (ctx) => {
      const c = await CoverageService.lockOneCoverage(ctx, id);
      if (c.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (c.status !== 'CONFIRMED') {
        throw new AccessRefusal('CONFLICT', 'Only confirmed coverage can be released.');
      }
      CoverageService.assertNotInvolved(
        ctx,
        [c.holder_person_id, c.substitute_person_id],
        { type: 'coverage_assignment', id },
        'coverage:release_own',
      );
      CoverageService.assertNotStarted(ctx, c.start_at);
      const note = input.note ? redactFreeText(input.note).slice(0, 300) : null;
      await ctx.tx.$executeRaw`
        UPDATE coverage_assignments SET status = 'RELEASED',
          released_reason_category = ${input.reasonCategory}::coverage_reason_category,
          released_note = ${note}, self_prepared = false, revision = revision + 1,
          version = version + 1, updated_by_id = ${auth.user.id}::uuid,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}::uuid`;
      await CoverageService.coverageRevision(ctx.tx, auth.user.id, [id], 'RELEASED', null);
      await this.auditCoverage(
        ctx,
        'coverage.released',
        { type: 'coverage_assignment', id },
        input.note,
        {
          requirementId: c.requirement_id,
          reasonCategory: input.reasonCategory,
          pendingPublication: true,
        },
      );
      return this.coverageView(ctx, c.requirement_id, id);
    });
  }

  /** `POST /schedules/coverage-assignments/:id/cancel`: PROPOSED or DRAFT (never published). */
  async cancelCoverage(
    auth: AuthContext,
    id: string,
    input: CancelCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    const c0 = await this.coverageDuty(id);
    return this.withCoverage(auth, c0, async (ctx) => {
      const c = await CoverageService.lockOneCoverage(ctx, id);
      if (c.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (c.status !== 'PROPOSED' && c.status !== 'DRAFT') {
        throw new AccessRefusal(
          'CONFLICT',
          'Only proposed or draft coverage can be cancelled; confirmed coverage is released instead.',
        );
      }
      const note = input.reason ? redactFreeText(input.reason).slice(0, 500) : null;
      await ctx.tx.$executeRaw`
        UPDATE coverage_assignments SET status = 'CANCELLED', revision = revision + 1,
          version = version + 1, updated_by_id = ${auth.user.id}::uuid,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}::uuid`;
      await CoverageService.coverageRevision(ctx.tx, auth.user.id, [id], 'CANCELLED', note);
      await this.auditCoverage(
        ctx,
        'coverage.cancelled',
        { type: 'coverage_assignment', id },
        input.reason,
        {
          requirementId: c.requirement_id,
          from: c.status,
        },
      );
      return this.coverageView(ctx, c.requirement_id, id);
    });
  }

  private async coverageView(
    ctx: Ctx,
    requirementId: string,
    id: string,
  ): Promise<CoverageAssignment> {
    const [view] = await this.views(
      ctx.tx,
      ctx,
      [requirementId],
      true,
      CoverageService.busyAudit(ctx, 'coverage_assignment', { requirementId, coverageId: id }, id),
    );
    const c = view?.coverage.find((x) => x.id === id);
    if (!c) throw new Error('coverage missing from its request');
    return c;
  }

  // -------------------------------------------------------------------------
  // Views (board, mutation responses)
  // -------------------------------------------------------------------------

  /** D-5: the BUSY read audit of a mutation response's detailed view (in its transaction). */
  private static busyAudit(
    ctx: Ctx,
    view: BusyDisclosureView,
    context: Record<string, string>,
    onlyCoverageId?: string,
  ): BusyAudit {
    return {
      auth: ctx.auth,
      tx: ctx.tx,
      view,
      context,
      ...(onlyCoverageId ? { onlyCoverageId } : {}),
    };
  }

  /**
   * Request views with their coverage. Working readers (schedules.manage + workforce.read on
   * the duty) see the working state, the reason category and, if `detailed`, each coverage's
   * current eligibility and conflicts; other readers see the published state only. Substitutes
   * are named only where `schedules.read` reaches their assignment (with age protection); pay
   * arrangements only with `schedules.read_coverage_terms` (S15). Notes are never returned.
   */
  private async views(
    reader: Reader,
    a: {
      acc: ScheduleAccess;
      terms: Coverage;
      today: string;
      timeZone: string;
      usersRead: boolean;
    },
    ids: readonly string[],
    detailed: boolean,
    busy?: BusyAudit,
  ): Promise<CoverageRequirement[]> {
    if (ids.length === 0) return [];
    // D-5: conflicts are computed only for detailed (mutation) views, which are audited.
    if (detailed && !busy) throw new Error('a detailed coverage view needs its BUSY audit');
    const tally = new BusyTally();
    const reqs = await reader.$queryRaw<
      (RequirementRow & {
        local_date: Date;
        working: boolean;
        holder_name: string;
        slot_id: string | null;
      })[]
    >`
      SELECT q.id, q.occurrence_id, q.program_id, q.holder_assignment_id, q.holder_person_id,
             q.start_at, q.end_at, q.reason_category::text AS reason_category,
             q.release_state::text AS release_state, q.self_prepared, q.revision,
             q.published_revision, q.published_release_state::text AS published_release_state,
             q.published_start_at, q.published_end_at, q.version, o.local_date, o.slot_id,
             ${scheduleWorkingSql(a.acc, 'a', a.today, 'o.program_id')} AS working,
             person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS holder_name
      FROM coverage_requirements q
      JOIN shift_occurrences o ON o.id = q.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      JOIN persons p ON p.id = q.holder_person_id
      WHERE q.id = ANY(${[...ids]}::uuid[])`;
    const covs = await reader.$queryRaw<
      (CoverageRow & { visible: boolean; sub_working: boolean; substitute_name: string })[]
    >`
      SELECT c.id, c.requirement_id, c.occurrence_id, c.program_id, c.holder_person_id,
             c.substitute_assignment_id, c.substitute_person_id, c.start_at, c.end_at,
             c.pay_arrangement::text AS pay_arrangement, c.status::text AS status,
             c.published_status::text AS published_status, c.revision, c.published_revision,
             c.self_prepared, c.version,
             ${scheduleVisibleSql(a.acc, 'sa', a.today)} AS visible,
             ${scheduleWorkingSql(a.acc, 'sa', a.today)} AS sub_working,
             person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS substitute_name
      FROM coverage_assignments c
      JOIN assignments sa ON sa.id = c.substitute_assignment_id
      JOIN persons p ON p.id = c.substitute_person_id
      WHERE c.requirement_id = ANY(${[...ids]}::uuid[])
      ORDER BY c.start_at, c.id`;
    const active = detailed ? await enforcementActive(reader) : false;
    const toIv = (s: Date, e: Date): CoverageInterval => ({
      startAt: s.toISOString(),
      endAt: e.toISOString(),
      localStartTime: localTimeOf(s, a.timeZone),
      localEndTime: localTimeOf(e, a.timeZone),
    });
    const fromIv = (i: Interval) => toIv(new Date(i.start), new Date(i.end));
    const termsOk = (programId: string) => a.terms.org || a.terms.programs.includes(programId);
    // Batch 3.5 (R5.2, P35-12): for working readers, the holder and live substitutes who could
    // not see the in-app notice once this is published. One query for all requests; only
    // Persons the caller covers (workforce.read, age protection) are listed or counted.
    const LIVE = ['PROPOSED', 'DRAFT', 'CONFIRMED'];
    const notifiable = (q: (typeof reqs)[number]) => [
      q.holder_person_id,
      ...covs
        .filter((c) => c.requirement_id === q.id && c.visible && LIVE.includes(c.status))
        .map((c) => c.substitute_person_id),
    ];
    const workingReqs = reqs.filter((q) => q.working);
    let reasons: Map<string, UndeliverableReason> = new Map();
    let visibleUndeliverable: Map<string, string> = new Map();
    if (workingReqs.length > 0) {
      const workingIds = new Set(workingReqs.map((q) => q.id));
      reasons = await undeliverableOf(reader, [
        ...workingReqs.map((q) => q.holder_person_id),
        ...covs
          .filter((c) => workingIds.has(c.requirement_id) && c.visible)
          .map((c) => c.substitute_person_id),
      ]);
      visibleUndeliverable = await visiblePeople(
        reader,
        { read: a.acc.workforceRead, minors: a.acc.minors },
        a.today,
        [...reasons.keys()],
      );
    }
    const out: CoverageRequirement[] = [];
    for (const q of [...reqs].sort(
      (x, y) => x.start_at.getTime() - y.start_at.getTime() || (x.id < y.id ? -1 : 1),
    )) {
      const mine = covs.filter((c) => c.requirement_id === q.id);
      const working = q.working;
      const publishedOnly = (c: CoverageRow) =>
        c.published_status === 'CONFIRMED' || c.published_status === 'RELEASED';
      const shown = working ? mine : mine.filter(publishedOnly);
      // Working fill: RELEASED − CONFIRMED (not being released). Published: R12.3.
      const confirmedNow = mine
        .filter((c) => c.status === 'CONFIRMED')
        .map((c) => iv(c.start_at, c.end_at));
      const released = q.release_state === 'RELEASED' ? [iv(q.start_at, q.end_at)] : [];
      const pubReleased =
        q.published_release_state === 'RELEASED' && q.published_start_at && q.published_end_at
          ? [iv(q.published_start_at, q.published_end_at)]
          : [];
      const pubConfirmed = mine
        .filter((c) => c.published_status === 'CONFIRMED')
        .map((c) => iv(c.start_at, c.end_at));
      const published =
        q.published_release_state === null
          ? null
          : {
              releaseState: q.published_release_state as CoverageRequirement['releaseState'],
              fill: pubReleased.length > 0 ? fillStatus(pubReleased, pubConfirmed) : null,
              uncovered: subtract(pubReleased, pubConfirmed).map(fromIv),
            };
      const coverage: CoverageAssignment[] = [];
      let facts: DutyFacts | null = null;
      for (const c of shown) {
        let eligibility: CoverageAssignment['eligibility'] = null;
        let conflicts: CoverageAssignment['conflicts'] = null;
        // Security review M1: the substitute's eligibility and busy times only to callers with
        // working access to the substitute's assignment (never for a withheld substitute).
        if (
          detailed &&
          working &&
          c.sub_working &&
          ['PROPOSED', 'DRAFT', 'CONFIRMED'].includes(c.status)
        ) {
          facts ??= await dutyFacts(reader, q.occurrence_id);
          const sub = (await substituteFacts(reader, [c.substitute_assignment_id])).get(
            c.substitute_assignment_id,
          );
          if (facts && sub) {
            const assessment = (await assessSubstitutes(reader, facts, [sub], active)).get(
              sub.assignmentId,
            );
            if (assessment) eligibility = eligibilityView(assessment, active);
            const found = await substituteConflicts(reader, {
              personId: sub.personId,
              assignmentId: sub.assignmentId,
              programId: c.program_id,
              localDate: q.local_date,
              slotId: q.slot_id,
              start: c.start_at,
              end: c.end_at,
              coverageId: c.id,
            });
            conflicts = found.others.map((o) => ({
              startAt: o.start.toISOString(),
              endAt: o.end.toISOString(),
              authorized: o.authorized,
            }));
            const hidden = await hiddenCommitments(reader, a.acc, a.today, found.others);
            if (!busy?.onlyCoverageId || busy.onlyCoverageId === c.id) {
              tally.add(sub.personId, found.others.filter((o) => hidden.has(o.id)).length);
            }
          }
        }
        const status = working ? c.status : (c.published_status ?? c.status);
        coverage.push({
          id: c.id,
          requirementId: c.requirement_id,
          occurrenceId: c.occurrence_id,
          programId: c.program_id,
          substituteAssignmentId: c.visible ? c.substitute_assignment_id : null,
          substitute: c.visible
            ? { personId: c.substitute_person_id, displayName: c.substitute_name }
            : null,
          substituteWithheld: !c.visible,
          interval: toIv(c.start_at, c.end_at),
          status: status as CoverageAssignment['status'],
          publishedStatus: c.published_status as CoverageAssignment['publishedStatus'],
          pending: working
            ? c.published_revision !== c.revision &&
              c.status !== 'PROPOSED' &&
              c.status !== 'CANCELLED'
            : false,
          revision: c.revision,
          publishedRevision: c.published_revision,
          payArrangement: termsOk(c.program_id)
            ? (c.pay_arrangement as CoverageAssignment['payArrangement'])
            : null,
          termsWithheld: !termsOk(c.program_id),
          selfPrepared: c.self_prepared,
          eligibility,
          conflicts,
          undeliverable: working
            ? undeliverableList(
                c.visible ? [q.holder_person_id, c.substitute_person_id] : [q.holder_person_id],
                reasons,
                visibleUndeliverable,
                a.usersRead,
              )
            : null,
          version: c.version,
        });
      }
      const releaseState = working
        ? q.release_state
        : (q.published_release_state ?? q.release_state);
      out.push({
        id: q.id,
        occurrenceId: q.occurrence_id,
        programId: q.program_id,
        holderAssignmentId: q.holder_assignment_id,
        holder: { personId: q.holder_person_id, displayName: q.holder_name },
        localDate: fromDbDate(q.local_date),
        interval: working
          ? toIv(q.start_at, q.end_at)
          : toIv(q.published_start_at ?? q.start_at, q.published_end_at ?? q.end_at),
        releaseState: releaseState as CoverageRequirement['releaseState'],
        fill: working
          ? released.length > 0
            ? fillStatus(released, confirmedNow)
            : null
          : (published?.fill ?? null),
        uncovered: working
          ? subtract(released, confirmedNow).map(fromIv)
          : (published?.uncovered ?? []),
        published,
        pending:
          working &&
          q.published_revision !== q.revision &&
          !(q.published_revision === null && q.release_state !== 'RELEASED'),
        reasonCategory: working
          ? (q.reason_category as CoverageRequirement['reasonCategory'])
          : null,
        selfPrepared: q.self_prepared,
        revision: q.revision,
        publishedRevision: q.published_revision,
        coverage,
        undeliverable: working
          ? undeliverableList(notifiable(q), reasons, visibleUndeliverable, a.usersRead)
          : null,
        version: q.version,
      });
    }
    if (busy) {
      await recordBusyDisclosure(this.audit, busy.auth, busy.view, tally, busy.context, busy.tx);
    }
    return out;
  }

  /** `GET /schedules/coverage?programId&from&to&state` (the board). */
  async board(auth: AuthContext, q: CoverageBoardQuery): Promise<CoverageBoardResponse> {
    if (daysBetween(q.from, q.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        errors: [
          {
            location: 'query',
            path: 'to',
            code: 'custom',
            message: `the range is at most ${SCHEDULE_MAX_RANGE_DAYS} days`,
          },
        ],
      });
    }
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const program = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM programs WHERE id = ${q.programId}::uuid`;
    if (program.length === 0)
      throw new AppException('NOT_FOUND', { detail: 'No program with this ID.' });
    if (!(acc.read.org || acc.read.programs.includes(q.programId) || acc.read.anchor !== null)) {
      throw new AppException('FORBIDDEN', { detail: 'You cannot view this program’s coverage.' });
    }
    const timeZone = await this.timeZone(this.prisma);
    const today = localDate(this.clock.now(), timeZone);
    const terms = (
      await coverageFor(this.prisma, auth.user.id, nonSelf(grants), [
        'schedules.read_coverage_terms',
      ])
    )['schedules.read_coverage_terms'];
    const cursor = q.cursor ? CoverageService.decodeCursor(q.cursor) : null;
    const working = scheduleWorkingSql(acc, 'a', today, 'o.program_id');
    // Working readers see live requests (and published ones awaiting a withdrawal); other
    // readers only what is published as RELEASED (EXPLORING is manager-only, R12.2).
    const stateFilter =
      q.state === 'EXPLORING'
        ? Prisma.sql`${working} AND q.release_state = 'EXPLORING'`
        : q.state === undefined
          ? Prisma.sql`((${working} AND (q.release_state IN ('EXPLORING', 'RELEASED')
                                         OR q.published_release_state = 'RELEASED'))
                        OR q.published_release_state = 'RELEASED')`
          : Prisma.sql`((${working} AND q.release_state = 'RELEASED')
                        OR (NOT ${working} AND q.published_release_state = 'RELEASED'))`;
    const rows = await this.prisma.$queryRaw<{ id: string; start_at: Date }[]>`
      SELECT q.id, q.start_at FROM coverage_requirements q
      JOIN shift_occurrences o ON o.id = q.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      WHERE o.program_id = ${q.programId}::uuid
        AND o.local_date BETWEEN ${q.from}::date AND ${q.to}::date
        AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')}
        AND ${stateFilter}
        ${cursor ? Prisma.sql`AND (q.start_at, q.id) > (${cursor.t}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY q.start_at, q.id
      LIMIT ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    let items = await this.views(
      this.prisma,
      {
        acc,
        terms,
        today,
        timeZone,
        usersRead: await this.authz.grantsCover(grants, auth, 'users.read', ORGANIZATION_TARGET),
      },
      page.map((r) => r.id),
      false,
    );
    if (q.state === 'OPEN' || q.state === 'PARTIALLY_COVERED' || q.state === 'COVERED') {
      items = items.filter((i) => i.fill === q.state);
    }
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > q.limit && last ? CoverageService.encodeCursor(last.start_at, last.id) : null,
    };
  }

  private static encodeCursor(t: Date, id: string): string {
    return Buffer.from(JSON.stringify({ t: t.toISOString(), id })).toString('base64url');
  }

  private static decodeCursor(cursor: string): { t: string; id: string } {
    try {
      const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
        t?: unknown;
        id?: unknown;
      };
      if (
        typeof v.t === 'string' &&
        // Review L4 (and its re-review): only the exact ISO form this API emits, for a date that
        // exists (the round trip rejects 2026-02-30, which Date.parse accepts but PostgreSQL does
        // not), and a well-formed UUID; anything else is 400, never a database error.
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.t) &&
        v.t >= '0001' &&
        !Number.isNaN(Date.parse(v.t)) &&
        new Date(v.t).toISOString() === v.t &&
        typeof v.id === 'string' &&
        UUID.test(v.id)
      ) {
        return { t: v.t, id: v.id };
      }
    } catch {
      // fall through
    }
    throw new AppException('VALIDATION_FAILED', {
      errors: [{ location: 'query', path: 'cursor', code: 'custom', message: 'invalid cursor' }],
    });
  }

  // -------------------------------------------------------------------------
  // Candidates
  // -------------------------------------------------------------------------

  /**
   * `GET /schedules/coverage-requirements/:id/candidates` (§4): active assignments in the duty's
   * program current on its date (S12: SUPPLY_POOL or REGULAR), other than the holder's Person,
   * that the caller may schedule (`schedules.manage` + `workforce.read` covering them, age
   * protection). Each with its eligibility (3.4A engine, P34A-2 disclosure), I5 availability
   * and I7 conflicts (busy times only, S29). Paginated by name.
   */
  async candidates(
    auth: AuthContext,
    requirementId: string,
    q: CoverageCandidatesQuery,
  ): Promise<CoverageCandidatesResponse> {
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const timeZone = await this.timeZone(this.prisma);
    const now = this.clock.now();
    const today = localDate(now, timeZone);
    const reqs = await this.prisma.$queryRaw<
      (RequirementRow & { visible: boolean; working: boolean })[]
    >`
      SELECT q.*, q.release_state::text AS release_state,
             ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} AS visible,
             ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')} AS working
      FROM coverage_requirements q
      JOIN shift_occurrences o ON o.id = q.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      WHERE q.id = ${requirementId}::uuid`;
    const r = reqs[0];
    if (!r || (!r.visible && !r.working)) {
      throw new AppException('NOT_FOUND', { detail: NOT_FOUND_REQUEST });
    }
    if (!r.working) {
      throw new AppException('FORBIDDEN', { detail: 'You cannot look for cover for this duty.' });
    }
    const duty = await CoverageService.loadDuty(this.prisma, r.occurrence_id);
    const facts = await dutyFacts(this.prisma, r.occurrence_id);
    if (!duty || !facts) throw new AppException('NOT_FOUND', { detail: NOT_FOUND_DUTY });
    if (duty.slot_management === 'ORGANIZATION' && !(acc.manage.org && acc.workforceRead.org)) {
      throw new AppException('FORBIDDEN', { detail: 'You cannot look for cover for this duty.' });
    }
    let interval = iv(r.start_at, r.end_at);
    if (q.localStartTime !== undefined && q.localEndTime !== undefined) {
      const placed = placeWithinDuty(
        { localDate: fromDbDate(duty.local_date), startAt: duty.start_at, endAt: duty.end_at },
        q.localStartTime,
        q.localEndTime,
        timeZone,
      );
      if (!placed || placed.start < interval.start || placed.end > interval.end) {
        throw new AppException('VALIDATION_FAILED', {
          errors: [
            {
              location: 'query',
              path: 'localStartTime',
              code: 'custom',
              message: 'the interval must lie within the request',
            },
          ],
        });
      }
      interval = placed;
    }
    const cursor = q.cursor ? CoverageService.decodeNameCursor(q.cursor) : null;
    const rows = await this.prisma.$queryRaw<{ id: string; name: string }[]>`
      SELECT a.id,
             person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS name
      FROM assignments a JOIN persons p ON p.id = a.person_id
      WHERE a.program_id = ${duty.program_id}::uuid AND a.status = 'ACTIVE'
        AND a.start_date <= ${duty.local_date}::date
        AND (a.end_date IS NULL OR a.end_date >= ${duty.local_date}::date)
        AND a.person_id <> ${duty.person_id}::uuid
        AND ${scheduleWorkingSql(acc, 'a', today)}
        ${cursor ? Prisma.sql`AND (person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name), a.id) > (${cursor.n}, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY 2, a.id
      LIMIT ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    const subs = [
      ...(
        await substituteFacts(
          this.prisma,
          page.map((x) => x.id),
        )
      ).values(),
    ];
    const active = await enforcementActive(this.prisma);
    const assessed = await assessSubstitutes(this.prisma, facts, subs, active);
    const items: CoverageCandidatesResponse['items'] = [];
    const disclosed: { personId: string; others: SubstituteConflicts['others'] }[] = [];
    for (const x of page) {
      const sub = subs.find((s) => s.assignmentId === x.id);
      const a = assessed.get(x.id);
      if (!sub || !a) continue;
      const found = await substituteConflicts(this.prisma, {
        personId: sub.personId,
        assignmentId: sub.assignmentId,
        programId: duty.program_id,
        localDate: duty.local_date,
        slotId: duty.slot_id,
        start: new Date(interval.start),
        end: new Date(interval.end),
        coverageId: null,
      });
      disclosed.push({ personId: sub.personId, others: found.others });
      items.push({
        assignmentId: sub.assignmentId,
        person: { personId: sub.personId, displayName: sub.displayName },
        kind: sub.kind,
        positionId: sub.positionId,
        eligibility: eligibilityView(a, active),
        unavailable: found.sameAssignment,
        conflicts: found.others.map((o) => ({
          startAt: o.start.toISOString(),
          endAt: o.end.toISOString(),
          authorized: o.authorized,
        })),
      });
    }
    // D-5 (P33-14): one read-audit event when the page discloses busy time from duties or
    // coverage the caller cannot read; written before the response is released (fail closed).
    const hidden = await hiddenCommitments(
      this.prisma,
      acc,
      today,
      disclosed.flatMap((x) => x.others),
    );
    const tally = new BusyTally();
    for (const x of disclosed) {
      tally.add(x.personId, x.others.filter((o) => hidden.has(o.id)).length);
    }
    await recordBusyDisclosure(this.audit, auth, 'coverage_candidates', tally, { requirementId });
    const last = page[page.length - 1];
    return {
      requirementId,
      interval: {
        startAt: new Date(interval.start).toISOString(),
        endAt: new Date(interval.end).toISOString(),
        localStartTime: localTimeOf(interval.start, timeZone),
        localEndTime: localTimeOf(interval.end, timeZone),
      },
      items,
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify({ n: last.name, id: last.id })).toString('base64url')
          : null,
    };
  }

  private static decodeNameCursor(cursor: string): { n: string; id: string } {
    try {
      const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
        n?: unknown;
        id?: unknown;
      };
      if (
        typeof v.n === 'string' &&
        v.n.length <= 1000 &&
        !v.n.includes('\u0000') &&
        typeof v.id === 'string' &&
        UUID.test(v.id)
      ) {
        return { n: v.n, id: v.id };
      }
    } catch {
      // fall through
    }
    throw new AppException('VALIDATION_FAILED', {
      errors: [{ location: 'query', path: 'cursor', code: 'custom', message: 'invalid cursor' }],
    });
  }
}

/** Grants without SELF (exported for tests). */
export function nonSelfGrants(grants: readonly EffectiveGrant[]): EffectiveGrant[] {
  return nonSelf(grants);
}
