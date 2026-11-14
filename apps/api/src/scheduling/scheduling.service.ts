import { Injectable } from '@nestjs/common';
import {
  bulkOccurrencesResponseSchema,
  shiftOccurrenceSchema,
  templateCreatedResponseSchema,
  type BulkOccurrencesRequest,
  type BulkOccurrencesResponse,
  type CancelOccurrenceRequest,
  type CancelTemplateRequest,
  type CreateOccurrenceRequest,
  type CreateTemplateRequest,
  type EndTemplateRequest,
  type ExtendTemplateRequest,
  type MaterializeResponse,
  type OccurrenceListQuery,
  type OccurrenceListResponse,
  type OccurrenceRevisionsResponse,
  SCHEDULE_HORIZON_DAYS,
  SCHEDULE_HORIZON_WARNING_DAYS,
  SCHEDULE_MAX_RANGE_DAYS,
  SCHEDULE_PREVIEW_WEEKS,
  type ScheduleTemplate,
  type ShiftOccurrence,
  type TemplateChangeResponse,
  type TemplateCreatedResponse,
  type TemplateListQuery,
  type TemplateListResponse,
  type UpdateOccurrenceRequest,
  type UpdateTemplateRequest,
  type ActivateTemplateRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate, toDbDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import {
  Prisma,
  type ScheduleCancellationCategory,
  type ScheduleChangeReason,
  type ScheduleTemplate as TemplateRow,
  type ShiftOccurrence as OccurrenceRow,
  type ShiftOccurrenceRevision as RevisionRow,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertReaches } from '../workforce/scope-coverage.js';
import { expandRule, ruleProblems, type WeeklyRule } from './recurrence.js';
import {
  type ScheduleAccess,
  scheduleAccess,
  scheduleVisibleSql,
  scheduleWorkingSql,
} from './scheduling-access.js';
import {
  eligibilityOutcome,
  enforcementActive,
  evaluateDuties,
  findingsOf,
} from './eligibility.js';
import { uuid7 } from './uuid7.js';
import {
  addDays,
  daysBetween,
  DutyTimeError,
  type ResolvedDuty,
  resolveDuty,
} from './wall-time.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const NOT_FOUND_ASSIGNMENT = 'No assignment with this ID.';
const NOT_FOUND_TEMPLATE = 'No schedule template with this ID.';
const NOT_FOUND_OCCURRENCE = 'No duty with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
const STARTED_PROBLEM = 'the duty would already have started; not created or changed';
const LOCATION_PROBLEM = 'the work location is not active for the program on this date';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const DUTY_PROBLEMS: Record<string, string> = {
  END_NOT_AFTER_START: 'the end must be after the start',
  LONGER_THAN_24_HOURS: 'a duty lasts at most 24 hours (S4)',
  OVERNIGHT_REQUIRED: 'an end at or before the start needs endDayOffset 1 (overnight)',
  INVALID_INPUT: 'invalid date or time',
};

const validation = (path: string, message: string) =>
  new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });

const notFound = (detail: string) => new AppException('NOT_FOUND', { detail });

/** `HH:MM` ↔ the `Date` Prisma uses for a `time` column (1970-01-01, UTC). */
export function timeToDb(value: string): Date {
  return new Date(`1970-01-01T${value}:00.000Z`);
}
export function timeFromDb(value: Date): string {
  return value.toISOString().slice(11, 16);
}

/** The PostgreSQL error code and message behind a Prisma error (driver adapter), if any. */
export function databaseCause(error: unknown): { code?: string; message?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const c = current as Record<string, unknown>;
    // Prisma's raw-query wrapper (P2010) carries the SQLSTATE in meta.code or its message.
    if (c.code === 'P2010' && typeof c.message === 'string') {
      const meta = c.meta as Record<string, unknown> | undefined;
      const state =
        typeof meta?.code === 'string' ? meta.code : /Code: `([0-9A-Z]{5})`/.exec(c.message)?.[1];
      if (state) return { code: state, message: c.message };
    }
    if (typeof c.code === 'string' && /^[0-9A-Z]{5}$/.test(c.code)) {
      return { code: c.code, message: typeof c.message === 'string' ? c.message : undefined };
    }
    const meta = c.meta as Record<string, unknown> | undefined;
    current = meta?.driverAdapterError ?? c.cause;
  }
  return {};
}

/**
 * Commit-time database refusals (deferred constraints and triggers) become client errors. Only
 * reachable when the service's own checks were bypassed by a race the locks do not order.
 */
export async function mapScheduleDatabaseErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const cause = databaseCause(error);
    // Batch 3.4B: coverage invariants (R2 I3–I6, R12). Checked first: a duty edit that would
    // leave coverage outside it is `409 COVERAGE_OUTSIDE_DUTY` whatever the path (§9.6).
    if (cause.message?.includes('coverage_outside_duty')) {
      throw new AppException('COVERAGE_OUTSIDE_DUTY', {
        detail:
          'This change would leave a coverage request or coverage outside its duty. Withdraw or release the coverage first.',
      });
    }
    if (
      (cause.code === '23P01' || cause.code === '23514') &&
      /coverage_(requirements|assignments)_|coverage_substitute_busy|coverage_not_released|coverage_substitute_assignment|coverage_volunteer|coverage_assignments_not_holder/.test(
        cause.message ?? '',
      )
    ) {
      throw new AppException('CONFLICT', {
        detail: 'The coverage changed at the same time. Reload and try again.',
      });
    }
    if (cause.code === '23P01' && cause.message?.includes('responsibility_slots_key')) {
      throw new AppException('CONFLICT', {
        detail: 'This responsibility slot was created at the same time. Reload and try again.',
      });
    }
    if (cause.code === '23P01' && cause.message?.includes('slot_assignment_key')) {
      throw new AppException('CONFLICT', {
        detail: 'This assignment already holds the responsibility slot.',
      });
    }
    if (cause.code === '23P01') {
      throw new AppException('CONFLICT', {
        detail: 'The duty would overlap another duty of the same assignment.',
      });
    }
    if (cause.code === '23514' && cause.message?.includes('schedule_revision')) {
      throw new AppException('CONFLICT', {
        detail: 'The schedule changed at the same time. Reload and try again.',
      });
    }
    if (cause.code === 'P2028' || (error as { code?: unknown })?.code === 'P2028') {
      // The interactive transaction outlived its limit (review M2): nothing was written.
      throw new AppException('CONFLICT', {
        detail: 'The schedule is busy. Try again in a moment.',
      });
    }
    if (cause.code === '40P01' || cause.code === '40001') {
      // Two commit-time checks waited on each other; PostgreSQL aborted this one. Nothing was
      // written; the client may retry.
      throw new AppException('CONFLICT', {
        detail: 'The schedule changed at the same time. Reload and try again.',
      });
    }
    if (cause.code === '23514' && cause.message?.includes('slot_holder_limit')) {
      throw new AppException('SLOT_HOLDER_LIMIT', {
        detail: 'A single-holder responsibility slot can have only one responsible holder.',
      });
    }
    if (cause.code === '23514' && cause.message?.includes('slot_management')) {
      throw new AppException('CONFLICT', {
        // Generic on purpose (review L-1): the API refuses every case its caller may know
        // about first; this database refusal must not name age protection.
        detail: 'The schedule changed at the same time. Reload and try again.',
      });
    }
    if (cause.code === '23514' && cause.message?.includes('slot_integrity')) {
      throw new AppException('CONFLICT', {
        detail: 'The duty does not fit its responsibility slot (program, date or interval).',
      });
    }
    if (cause.code === '23514' && cause.message?.includes('schedule_containment')) {
      throw new AppException('CONFLICT', {
        detail: 'The duty or template must lie within its active assignment.',
      });
    }
    throw error;
  }
}

/**
 * Batch 3.4B (R2 I3, §9.6): a duty may not move or shrink so that a live coverage request or
 * its coverage falls outside it (`409 COVERAGE_OUTSIDE_DUTY`); the database refuses it at commit
 * whatever the path.
 */
export async function assertCoverageFits(
  tx: Tx,
  occurrenceId: string,
  startAt: Date,
  endAt: Date,
): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM coverage_requirements
    WHERE occurrence_id = ${occurrenceId}::uuid AND release_state IN ('EXPLORING', 'RELEASED')
      AND (start_at < ${startAt}::timestamptz OR end_at > ${endAt}::timestamptz)
    LIMIT 1`;
  if (rows.length > 0) {
    throw new AccessRefusal(
      'COVERAGE_OUTSIDE_DUTY',
      'This change would leave a coverage request or coverage outside the duty. Withdraw or release the coverage first.',
    );
  }
}

/**
 * Batch 3.4B (SA43, R12.2): when duties are cancelled, their live requests become CANCELLED,
 * their PROPOSED and DRAFT coverage CANCELLED and their CONFIRMED coverage RELEASED, all as
 * working changes that publish with the duties' cancellations. The callers hold the duties'
 * Person locks (the holders'); the substitutes only lose commitments, so they need none.
 */
export async function cancelDutyCoverage(
  tx: Tx,
  actorUserId: string,
  occurrenceIds: readonly string[],
  reason: 'DUTY_CANCELLED' | 'SUPERSEDED',
): Promise<{ requirements: number; released: number; cancelled: number }> {
  if (occurrenceIds.length === 0) return { requirements: 0, released: 0, cancelled: 0 };
  const ids = [...occurrenceIds];
  const correlationId = getRequestContext()?.correlationId ?? null;
  const reqs = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM coverage_requirements
    WHERE occurrence_id = ANY(${ids}::uuid[]) AND release_state IN ('EXPLORING', 'RELEASED')
    ORDER BY id FOR UPDATE`;
  const covs = await tx.$queryRaw<{ id: string; status: string }[]>`
    SELECT id, status::text AS status FROM coverage_assignments
    WHERE occurrence_id = ANY(${ids}::uuid[]) AND status IN ('PROPOSED', 'DRAFT', 'CONFIRMED')
    ORDER BY id FOR UPDATE`;
  const target = reason === 'SUPERSEDED' ? 'SUPERSEDED' : 'CANCELLED';
  const toCancel = covs.filter((c) => c.status !== 'CONFIRMED').map((c) => c.id);
  const toRelease = covs.filter((c) => c.status === 'CONFIRMED').map((c) => c.id);
  if (toCancel.length > 0) {
    await tx.$executeRaw`
      UPDATE coverage_assignments SET status = ${target}::coverage_assignment_status,
        revision = revision + 1, version = version + 1, updated_by_id = ${actorUserId}::uuid,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ANY(${toCancel}::uuid[])`;
  }
  if (toRelease.length > 0) {
    await tx.$executeRaw`
      UPDATE coverage_assignments SET
        status = ${reason === 'SUPERSEDED' ? 'SUPERSEDED' : 'RELEASED'}::coverage_assignment_status,
        revision = revision + 1, version = version + 1, updated_by_id = ${actorUserId}::uuid,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ANY(${toRelease}::uuid[])`;
  }
  const changed = [...toCancel, ...toRelease];
  if (changed.length > 0) {
    await tx.$executeRaw`
      INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
        substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
        status, self_prepared, released_reason_category, change_reason, actor_user_id,
        correlation_id)
      SELECT id, revision, requirement_id, substitute_assignment_id, substitute_person_id,
             start_at, end_at, pay_arrangement, status, self_prepared, released_reason_category,
             ${reason}::coverage_change_reason, ${actorUserId}::uuid, ${correlationId}
      FROM coverage_assignments WHERE id = ANY(${changed}::uuid[])`;
  }
  const reqIds = reqs.map((r) => r.id);
  if (reqIds.length > 0) {
    await tx.$executeRaw`
      UPDATE coverage_requirements SET release_state = ${target}::coverage_release_state,
        revision = revision + 1, version = version + 1, updated_by_id = ${actorUserId}::uuid,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ANY(${reqIds}::uuid[])`;
    await tx.$executeRaw`
      INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
        start_at, end_at, reason_category, reason_note, release_state, self_prepared,
        change_reason, actor_user_id, correlation_id)
      SELECT id, revision, occurrence_id, start_at, end_at, reason_category, reason_note,
             release_state, self_prepared, ${reason}::coverage_change_reason,
             ${actorUserId}::uuid, ${correlationId}
      FROM coverage_requirements WHERE id = ANY(${reqIds}::uuid[])`;
  }
  return { requirements: reqIds.length, released: toRelease.length, cancelled: toCancel.length };
}

interface AssignmentContext {
  id: string;
  person_id: string;
  program_id: string;
  position_id: string;
  work_location_id: string | null;
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
}

export interface WriteContext {
  tx: Tx;
  auth: AuthContext;
  acc: ScheduleAccess;
  assignment: AssignmentContext;
  today: string;
  now: Date;
  timeZone: string;
  /** The actor is the duty holder (R6, S39): drafts only, marked `self_prepared`. */
  self: boolean;
}

interface NewDuty {
  localDate: string;
  localStartTime: string;
  localEndTime: string;
  endDayOffset: 0 | 1;
  label: string | null;
  workLocationId: string | null;
}

/**
 * Core scheduling (Phase 3, Batch 3.1A): weekly templates, their materialized duties, one-off
 * and bulk duties, draft edits and cancellations, and reads. Design: ARCHITECTURE §2–§4, §8,
 * §10; API-CONTRACTS §1–§2; DATA-MODEL §2.
 *
 * Every mutation runs through {@link AccessMutations} with the SHARED access-control lock
 * (grants and session re-read inside the transaction), then locks rows in the approved order
 * (ARCHITECTURE §10): the Person `FOR UPDATE`, the assignment `FOR SHARE`, the template
 * `FOR UPDATE`, the duties (ascending id) `FOR UPDATE`. Locking the Person serializes every
 * schedule write of one Person, so the service's own overlap and containment checks see a
 * stable state; the deferrable exclusion constraints (I1, I2) and deferred containment
 * triggers (I6) in the database are the backstop at commit.
 *
 * Batch 3.1A creates drafts only. Every change writes a new revision snapshot (the database
 * checks the working copy equals it at commit) and an audit event.
 */
@Injectable()
export class SchedulingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  private async readAccess(auth: AuthContext) {
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const timeZone = await this.timeZone(this.prisma);
    const now = this.clock.now();
    return { acc, timeZone, now, today: localDate(now, timeZone) };
  }

  /**
   * A schedule mutation on one assignment: shared lock, fresh grants, then the Person row
   * `FOR UPDATE` and the assignment `FOR SHARE`. A missing or hidden assignment is `404`; a
   * visible one the caller cannot manage is `403` (audited).
   */
  private write<T>(
    auth: AuthContext,
    assignmentId: string,
    work: (ctx: WriteContext) => Promise<T>,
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
          const owner = await tx.$queryRaw<{ person_id: string }[]>`
            SELECT person_id FROM assignments WHERE id = ${assignmentId}::uuid`;
          const personId = owner[0]?.person_id;
          if (!personId) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR UPDATE`;
          const rows = await tx.$queryRaw<
            (AssignmentContext & { visible: boolean; working: boolean })[]
          >`
            SELECT a.id, a.person_id, a.program_id, a.position_id, a.work_location_id,
                   a.start_date, a.end_date, a.status::text AS status,
                   ${scheduleVisibleSql(acc, 'a', today)} AS visible,
                   ${scheduleWorkingSql(acc, 'a', today)} AS working
            FROM assignments a WHERE a.id = ${assignmentId}::uuid FOR SHARE`;
          const a = rows[0];
          if (!a || (!a.visible && !a.working)) {
            throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENT);
          }
          if (!a.working) {
            throw new AccessRefusal('FORBIDDEN', 'You can view this schedule but not change it.', {
              action: 'access.denied',
              subject: { type: 'assignment', id: assignmentId },
              details: {
                required: ['schedules.manage', 'workforce.read'],
                where: 'schedule:scope',
              },
            });
          }
          if (a.status !== 'ACTIVE') {
            throw new AccessRefusal('CONFLICT', 'A cancelled assignment cannot be scheduled.');
          }
          const actor = await tx.$queryRaw<{ person_id: string | null }[]>`
            SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
          const self = actor[0]?.person_id === a.person_id;
          return work({ tx, auth, acc, assignment: a, today, now, timeZone, self });
        },
        { lock: 'shared' },
      ),
    );
  }

  /** The assignment of a template or duty (unlocked; the write path re-checks under locks). */
  private async ownerOf(table: 'template' | 'occurrence', id: string): Promise<string> {
    const rows =
      table === 'template'
        ? await this.prisma.$queryRaw<{ assignment_id: string }[]>`
            SELECT assignment_id FROM schedule_templates WHERE id = ${id}::uuid`
        : await this.prisma.$queryRaw<{ assignment_id: string }[]>`
            SELECT assignment_id FROM shift_occurrences WHERE id = ${id}::uuid`;
    return rows[0]?.assignment_id ?? NIL_UUID;
  }

  /** The template, locked, belonging to the context's assignment. Hidden = missing. */
  private async lockTemplate(ctx: WriteContext, id: string): Promise<TemplateRow> {
    await ctx.tx.$queryRaw`SELECT id FROM schedule_templates WHERE id = ${id}::uuid FOR UPDATE`;
    const t = await ctx.tx.scheduleTemplate.findUnique({ where: { id } });
    if (!t || t.assignmentId !== ctx.assignment.id) {
      throw new AccessRefusal('NOT_FOUND', NOT_FOUND_TEMPLATE);
    }
    return t;
  }

  private async lockOccurrence(ctx: WriteContext, id: string): Promise<OccurrenceRow> {
    await ctx.tx.$queryRaw`SELECT id FROM shift_occurrences WHERE id = ${id}::uuid FOR UPDATE`;
    const o = await ctx.tx.shiftOccurrence.findUnique({ where: { id } });
    if (!o || o.assignmentId !== ctx.assignment.id) {
      throw new AccessRefusal('NOT_FOUND', NOT_FOUND_OCCURRENCE);
    }
    return o;
  }

  /** A work location for a duty or template: ACTIVE and linked to the program on `date`. */
  private async checkWorkLocation(
    ctx: WriteContext,
    workLocationId: string,
    date: string,
    path: string,
  ): Promise<void> {
    const bad = await this.unavailableLocationDates(ctx, workLocationId, [date]);
    if (bad.size > 0) {
      throw validation(path, 'must be an active work location of the assignment’s program');
    }
  }

  /**
   * Security review I4: the dates on which `workLocationId` is NOT an active location linked to
   * the assignment's program. Used for every way a duty gets a location (explicit, defaulted
   * from the template or the assignment, materialized, regenerated), one query per call.
   */
  private async unavailableLocationDates(
    ctx: WriteContext,
    workLocationId: string | null,
    dates: readonly string[],
  ): Promise<Set<string>> {
    if (workLocationId === null || dates.length === 0) return new Set();
    // Review S-1: lock the location and its links to this program FOR SHARE, so a concurrent
    // deactivation or link end waits for this transaction (and vice versa).
    await ctx.tx.$queryRaw`
      SELECT id FROM work_locations WHERE id = ${workLocationId}::uuid FOR SHARE`;
    await ctx.tx.$queryRaw`
      SELECT id FROM program_work_locations
      WHERE work_location_id = ${workLocationId}::uuid
        AND program_id = ${ctx.assignment.program_id}::uuid
      ORDER BY id FOR SHARE`;
    const rows = await ctx.tx.$queryRaw<{ d: Date }[]>`
      SELECT d::date AS d FROM unnest(${[...new Set(dates)]}::date[]) AS d
      WHERE NOT EXISTS (
        SELECT 1 FROM work_locations w JOIN program_work_locations l ON l.work_location_id = w.id
        WHERE w.id = ${workLocationId}::uuid AND w.status = 'ACTIVE'
          AND l.program_id = ${ctx.assignment.program_id}::uuid
          AND l.start_date <= d AND (l.end_date IS NULL OR l.end_date >= d))`;
    return new Set(rows.map((r) => fromDbDate(r.d)));
  }

  /** The assignment's dates contain `date` (the attribution date, S6). */
  private within(ctx: WriteContext, date: string): boolean {
    const start = fromDbDate(ctx.assignment.start_date);
    const end = ctx.assignment.end_date ? fromDbDate(ctx.assignment.end_date) : null;
    return date >= start && (end === null || date <= end);
  }

  private resolve(ctx: WriteContext, duty: NewDuty, path: string) {
    try {
      return resolveDuty(
        {
          localDate: duty.localDate,
          localStartTime: duty.localStartTime,
          localEndTime: duty.localEndTime,
          endDayOffset: duty.endDayOffset,
        },
        ctx.timeZone,
      );
    } catch (error) {
      if (error instanceof DutyTimeError) {
        throw validation(path, DUTY_PROBLEMS[error.problem] ?? 'invalid duty times');
      }
      throw error;
    }
  }

  /**
   * I1 at the service level: the new intervals must not overlap each other or any live duty of
   * the same assignment (other than `excluding`). `409 CONFLICT` with the conflicting duties.
   */
  private async assertNoOverlap(
    ctx: WriteContext,
    intervals: { startAt: Date; endAt: Date; localDate: string }[],
    excluding: readonly string[],
  ): Promise<void> {
    const sorted = [...intervals].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (prev && cur && cur.startAt < prev.endAt) {
        throw new AccessRefusal(
          'CONFLICT',
          `Two of the duties overlap each other (${prev.localDate} and ${cur.localDate}).`,
        );
      }
    }
    if (intervals.length === 0) return;
    const rows = await ctx.tx.$queryRaw<{ id: string; local_date: Date }[]>`
      SELECT DISTINCT o.id, o.local_date FROM shift_occurrences o
      JOIN unnest(${intervals.map((i) => i.startAt)}::timestamptz[],
                  ${intervals.map((i) => i.endAt)}::timestamptz[]) AS n(s, e)
        ON tstzrange(o.start_at, o.end_at, '[)') && tstzrange(n.s, n.e, '[)')
      WHERE o.assignment_id = ${ctx.assignment.id}::uuid AND o.status <> 'CANCELLED'
        AND NOT (o.id = ANY(${[...excluding]}::uuid[]))
      ORDER BY o.local_date, o.id LIMIT 20`;
    if (rows.length > 0) {
      throw new AccessRefusal(
        'CONFLICT',
        'The duty would overlap another duty of the same assignment.',
        undefined,
        {
          schedule: {
            scheduleOverlaps: rows.map((r) => ({
              occurrenceId: r.id,
              localDate: fromDbDate(r.local_date),
            })),
          },
        },
      );
    }
  }

  private revisionData(
    o: OccurrenceRow,
    reason: ScheduleChangeReason,
    note: string | null,
    actor: string,
    cancellationCategory: ScheduleCancellationCategory | null = null,
  ): Prisma.ShiftOccurrenceRevisionCreateManyInput {
    return {
      occurrenceId: o.id,
      revision: o.revision,
      assignmentId: o.assignmentId,
      personId: o.personId,
      programId: o.programId,
      positionId: o.positionId,
      workLocationId: o.workLocationId,
      templateId: o.templateId,
      slotId: o.slotId,
      succeedsOccurrenceId: o.succeedsOccurrenceId,
      origin: o.origin,
      localDate: o.localDate,
      localStartTime: o.localStartTime,
      localEndTime: o.localEndTime,
      endDayOffset: o.endDayOffset,
      startAt: o.startAt,
      endAt: o.endAt,
      dstFlags: o.dstFlags,
      label: o.label,
      detached: o.detached,
      status: o.status,
      selfPrepared: o.selfPrepared,
      changeReason: reason,
      cancellationCategory,
      reasonNote: note ? redactFreeText(note).slice(0, 500) : null,
      actorUserId: actor,
      correlationId: getRequestContext()?.correlationId ?? null,
    };
  }

  /** Inserts draft duties (revision 1) and their revision snapshots. */
  private async insertDuties(
    ctx: WriteContext,
    duties: (NewDuty & {
      startAt: Date;
      endAt: Date;
      dstFlags: string[];
      templateId: string | null;
    })[],
    reason: ScheduleChangeReason,
    note: string | null,
  ): Promise<OccurrenceRow[]> {
    if (duties.length === 0) return [];
    // One set-based statement inserts the duties and their revision-1 snapshots (performance
    // review 2026-11-09: the ORM's per-row bulk path dominated 26-week materialization). The
    // snapshot is copied from the inserted rows, so it equals the working copy by construction
    // (the deferred revision check still verifies it at commit). Backfilled duties (start ≤ now,
    // D5) are recorded as CORRECTION.
    const ids = duties.map(() => uuid7());
    const actor = ctx.auth.user.id;
    const correlationId = getRequestContext()?.correlationId ?? null;
    const reasonNote = note ? redactFreeText(note).slice(0, 500) : null;
    await ctx.tx.$executeRaw`
      WITH input AS (
        SELECT * FROM unnest(
          ${ids}::uuid[],
          ${duties.map((d) => d.workLocationId)}::uuid[],
          ${duties.map((d) => d.templateId)}::uuid[],
          ${duties.map((d) => d.localDate)}::date[],
          ${duties.map((d) => d.localStartTime)}::time[],
          ${duties.map((d) => d.localEndTime)}::time[],
          ${duties.map((d) => d.endDayOffset)}::smallint[],
          ${duties.map((d) => d.startAt)}::timestamptz[],
          ${duties.map((d) => d.endAt)}::timestamptz[],
          ${duties.map((d) => d.dstFlags.join(','))}::text[],
          ${duties.map((d) => d.label)}::text[]
        ) AS i(id, work_location_id, template_id, local_date, local_start_time, local_end_time,
               end_day_offset, start_at, end_at, dst_flags, label)
      ), inserted AS (
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          work_location_id, template_id, occurrence_date, origin, local_date, local_start_time,
          local_end_time, end_day_offset, start_at, end_at, dst_flags, label, self_prepared,
          created_by_id, updated_by_id, updated_at)
        SELECT i.id, ${ctx.assignment.id}::uuid, ${ctx.assignment.person_id}::uuid,
               ${ctx.assignment.program_id}::uuid, ${ctx.assignment.position_id}::uuid,
               i.work_location_id, i.template_id,
               CASE WHEN i.template_id IS NULL THEN NULL ELSE i.local_date END,
               (CASE WHEN i.template_id IS NULL THEN 'ONE_OFF' ELSE 'TEMPLATE' END)::occurrence_origin,
               i.local_date, i.local_start_time, i.local_end_time, i.end_day_offset, i.start_at,
               i.end_at, coalesce(string_to_array(nullif(i.dst_flags, ''), ','), ARRAY[]::text[]),
               i.label, ${ctx.self}, ${actor}::uuid, ${actor}::uuid, CURRENT_TIMESTAMP
        FROM input i
        RETURNING *
      )
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, work_location_id, template_id, origin, local_date,
        local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags, label,
        detached, status, self_prepared, change_reason, reason_note, actor_user_id, correlation_id)
      SELECT o.id, o.revision, o.assignment_id, o.person_id, o.program_id, o.position_id,
             o.work_location_id, o.template_id, o.origin, o.local_date, o.local_start_time,
             o.local_end_time, o.end_day_offset, o.start_at, o.end_at, o.dst_flags, o.label,
             o.detached, o.status, o.self_prepared,
             (CASE WHEN o.start_at <= ${ctx.now}::timestamptz THEN 'CORRECTION' ELSE ${reason} END)::schedule_change_reason,
             ${reasonNote}, ${actor}::uuid, ${correlationId}
      FROM inserted o`;
    const created = await ctx.tx.shiftOccurrence.findMany({
      where: { id: { in: ids } },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
    });
    return created;
  }

  /** Applies a change to a duty as a new draft revision. */
  private async reviseDuty(
    ctx: WriteContext,
    o: OccurrenceRow,
    data: Prisma.ShiftOccurrenceUpdateInput,
    reason: ScheduleChangeReason,
    note: string | null,
    cancellationCategory: ScheduleCancellationCategory | null = null,
  ): Promise<OccurrenceRow> {
    const updated = await ctx.tx.shiftOccurrence.update({
      where: { id: o.id },
      data: {
        ...data,
        revision: { increment: 1 },
        version: { increment: 1 },
        updatedById: ctx.auth.user.id,
        // Marks who prepared this draft revision: its holder (R6) or another manager.
        selfPrepared: ctx.self,
      },
    });
    await ctx.tx.shiftOccurrenceRevision.create({
      data: this.revisionData(updated, reason, note, ctx.auth.user.id, cancellationCategory),
    });
    return updated;
  }

  private async auditSchedule(
    ctx: WriteContext,
    action: string,
    subject: { type: 'schedule_template' | 'shift_occurrence'; id: string },
    reason: string | undefined,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: ctx.auth.user.id },
        subject,
        ...(reason ? { reason } : {}),
        details: { ...details, selfPrepared: ctx.self },
      },
      ctx.tx,
    );
  }

  // -------------------------------------------------------------------------
  // Templates: projection
  // -------------------------------------------------------------------------

  private toTemplate(t: TemplateRow, today: string): ScheduleTemplate {
    const mt = t.materializedThrough ? fromDbDate(t.materializedThrough) : null;
    const end = t.endDate ? fromDbDate(t.endDate) : null;
    return {
      id: t.id,
      assignmentId: t.assignmentId,
      personId: t.personId,
      programId: t.programId,
      label: t.label,
      workLocationId: t.workLocationId,
      weekdays: [...t.weekdays].sort((a, b) => a - b),
      intervalWeeks: t.intervalWeeks,
      anchorDate: fromDbDate(t.anchorDate),
      startDate: fromDbDate(t.startDate),
      endDate: end,
      localStartTime: timeFromDb(t.localStartTime),
      localEndTime: timeFromDb(t.localEndTime),
      endDayOffset: t.endDayOffset === 1 ? 1 : 0,
      materializedThrough: mt,
      horizonWarning:
        t.status === 'ACTIVE' &&
        mt !== null &&
        (end === null || mt < end) &&
        daysBetween(today, mt) <= SCHEDULE_HORIZON_WARNING_DAYS,
      status: t.status,
      selfPrepared: t.selfPrepared,
      revision: t.revision,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      version: t.version,
    };
  }

  private rule(t: {
    weekdays: number[];
    intervalWeeks: number;
    anchorDate: string;
    startDate: string;
    endDate: string | null;
  }): WeeklyRule {
    return {
      weekdays: t.weekdays,
      intervalWeeks: t.intervalWeeks,
      anchorDate: t.anchorDate,
      startDate: t.startDate,
      endDate: t.endDate,
    };
  }

  private templateSnapshot(t: TemplateRow): Prisma.InputJsonObject {
    return {
      assignmentId: t.assignmentId,
      programId: t.programId,
      label: t.label,
      workLocationId: t.workLocationId,
      weekdays: [...t.weekdays],
      intervalWeeks: t.intervalWeeks,
      anchorDate: fromDbDate(t.anchorDate),
      startDate: fromDbDate(t.startDate),
      endDate: t.endDate ? fromDbDate(t.endDate) : null,
      localStartTime: timeFromDb(t.localStartTime),
      localEndTime: timeFromDb(t.localEndTime),
      endDayOffset: t.endDayOffset,
      materializedThrough: t.materializedThrough ? fromDbDate(t.materializedThrough) : null,
      status: t.status,
      selfPrepared: t.selfPrepared,
    };
  }

  private async recordTemplateRevision(
    ctx: WriteContext,
    t: TemplateRow,
    reason: ScheduleChangeReason,
    note: string | null,
  ): Promise<void> {
    await ctx.tx.scheduleTemplateRevision.create({
      data: {
        templateId: t.id,
        revision: t.revision,
        snapshot: this.templateSnapshot(t),
        changeReason: reason,
        reasonNote: note ? redactFreeText(note).slice(0, 500) : null,
        actorUserId: ctx.auth.user.id,
        correlationId: getRequestContext()?.correlationId ?? null,
      },
    });
  }

  /** Template dates lie within the assignment (I6; the database re-checks at commit). */
  private assertTemplateWithin(ctx: WriteContext, start: string, end: string | null): void {
    const aStart = fromDbDate(ctx.assignment.start_date);
    const aEnd = ctx.assignment.end_date ? fromDbDate(ctx.assignment.end_date) : null;
    if (start < aStart) throw validation('startDate', 'must not be before the assignment starts');
    if (aEnd !== null && (end === null || end > aEnd)) {
      throw validation('endDate', `must be on or before the assignment's last day (${aEnd})`);
    }
  }

  /** Validates the wall times once (nominal duration), so rules never hold impossible times. */
  private assertTemplateTimes(start: string, end: string, offset: 0 | 1): void {
    const s = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
    const e = Number(end.slice(0, 2)) * 60 + Number(end.slice(3)) + offset * 1440;
    if (offset === 0 && e <= s) {
      throw validation('endDayOffset', DUTY_PROBLEMS.OVERNIGHT_REQUIRED ?? 'invalid');
    }
    if (e - s > 1440)
      throw validation('localEndTime', DUTY_PROBLEMS.LONGER_THAN_24_HOURS ?? 'invalid');
  }

  private preview(t: TemplateRow, today: string, timeZone: string) {
    const start = fromDbDate(t.startDate) > today ? fromDbDate(t.startDate) : today;
    const dates = expandRule(
      this.rule({
        weekdays: t.weekdays,
        intervalWeeks: t.intervalWeeks,
        anchorDate: fromDbDate(t.anchorDate),
        startDate: fromDbDate(t.startDate),
        endDate: t.endDate ? fromDbDate(t.endDate) : null,
      }),
      start,
      addDays(start, SCHEDULE_PREVIEW_WEEKS * 7 - 1),
    );
    return dates.map((d) => {
      try {
        const r = resolveDuty(
          {
            localDate: d,
            localStartTime: timeFromDb(t.localStartTime),
            localEndTime: timeFromDb(t.localEndTime),
            endDayOffset: t.endDayOffset === 1 ? 1 : 0,
          },
          timeZone,
        );
        return {
          localDate: d,
          startAt: r.startAt.toISOString(),
          endAt: r.endAt.toISOString(),
          dstFlags: r.dstFlags,
          problem: null,
        };
      } catch (error) {
        const problem =
          error instanceof DutyTimeError
            ? (DUTY_PROBLEMS[error.problem] ?? error.problem)
            : 'invalid';
        return { localDate: d, startAt: null, endAt: null, dstFlags: [], problem };
      }
    });
  }

  /**
   * Materializes the template's dates in `[from, to]` (S3): one draft duty per date the rule
   * selects, skipping dates that already have a live duty or an individually changed
   * (detached) one, and dates whose wall times cannot form a valid duty (reported). All or
   * nothing: an overlap with another duty of the assignment refuses the whole operation.
   */
  private async materialize(
    ctx: WriteContext,
    t: TemplateRow,
    from: string,
    to: string,
  ): Promise<{ created: OccurrenceRow[]; skipped: { localDate: string; problem: string }[] }> {
    const end = t.endDate ? fromDbDate(t.endDate) : null;
    const last = end !== null && end < to ? end : to;
    const dates = expandRule(
      this.rule({
        weekdays: t.weekdays,
        intervalWeeks: t.intervalWeeks,
        anchorDate: fromDbDate(t.anchorDate),
        startDate: fromDbDate(t.startDate),
        endDate: end,
      }),
      from,
      last,
    );
    if (dates.length === 0) return { created: [], skipped: [] };
    const existing = await ctx.tx.$queryRaw<{ occurrence_date: Date }[]>`
      SELECT occurrence_date FROM shift_occurrences
      WHERE template_id = ${t.id}::uuid AND occurrence_date BETWEEN ${from}::date AND ${last}::date
        AND (status <> 'CANCELLED' OR detached)`;
    const taken = new Set(existing.map((r) => fromDbDate(r.occurrence_date)));
    const skipped: { localDate: string; problem: string }[] = [];
    const duties = [];
    for (const d of dates) {
      if (taken.has(d) || !this.within(ctx, d)) continue;
      try {
        const r = resolveDuty(
          {
            localDate: d,
            localStartTime: timeFromDb(t.localStartTime),
            localEndTime: timeFromDb(t.localEndTime),
            endDayOffset: t.endDayOffset === 1 ? 1 : 0,
          },
          ctx.timeZone,
        );
        const endDayOffset: 0 | 1 = t.endDayOffset === 1 ? 1 : 0;
        duties.push({
          localDate: d,
          localStartTime: timeFromDb(t.localStartTime),
          localEndTime: timeFromDb(t.localEndTime),
          endDayOffset,
          label: t.label,
          workLocationId: t.workLocationId,
          startAt: r.startAt,
          endAt: r.endAt,
          dstFlags: r.dstFlags,
          templateId: t.id,
        });
      } catch (error) {
        if (!(error instanceof DutyTimeError)) throw error;
        skipped.push({ localDate: d, problem: DUTY_PROBLEMS[error.problem] ?? error.problem });
      }
    }
    // D5: materialization never creates a duty that has already started (no silent history),
    // and I4: never one whose work location is unavailable on its date. Both are reported.
    const unavailable = await this.unavailableLocationDates(
      ctx,
      t.workLocationId,
      duties.map((d) => d.localDate),
    );
    const kept = [];
    for (const d of duties) {
      if (d.startAt <= ctx.now) {
        skipped.push({ localDate: d.localDate, problem: STARTED_PROBLEM });
      } else if (unavailable.has(d.localDate)) {
        skipped.push({ localDate: d.localDate, problem: LOCATION_PROBLEM });
      } else {
        kept.push(d);
      }
    }
    skipped.sort((a, b) => (a.localDate < b.localDate ? -1 : a.localDate > b.localDate ? 1 : 0));
    await this.assertNoOverlap(ctx, kept, []);
    const created = await this.insertDuties(ctx, kept, 'CREATED', null);
    return { created, skipped };
  }

  // -------------------------------------------------------------------------
  // Templates: reads
  // -------------------------------------------------------------------------

  async listTemplates(auth: AuthContext, query: TemplateListQuery): Promise<TemplateListResponse> {
    const { acc, today } = await this.readAccess(auth);
    // Templates are manager planning tools (PERMISSIONS-AND-SCOPES §1: "templates
    // (managers)"): they need working access, like unpublished duties.
    const conditions: Prisma.Sql[] = [
      scheduleVisibleSql(acc, 'a', today, 't.program_id'),
      scheduleWorkingSql(acc, 'a', today, 't.program_id'),
    ];
    if (query.programId) conditions.push(Prisma.sql`t.program_id = ${query.programId}::uuid`);
    if (query.assignmentId)
      conditions.push(Prisma.sql`t.assignment_id = ${query.assignmentId}::uuid`);
    if (query.status)
      conditions.push(Prisma.sql`t.status = ${query.status}::schedule_template_status`);
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t.id FROM schedule_templates t JOIN assignments a ON a.id = t.assignment_id
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY t.created_at, t.id LIMIT 1000`;
    const rows = await this.prisma.scheduleTemplate.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return { items: rows.map((t) => this.toTemplate(t, today)) };
  }

  async getTemplate(auth: AuthContext, id: string): Promise<ScheduleTemplate> {
    const { acc, today } = await this.readAccess(auth);
    const visible = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t.id FROM schedule_templates t JOIN assignments a ON a.id = t.assignment_id
      WHERE t.id = ${id}::uuid AND ${scheduleVisibleSql(acc, 'a', today, 't.program_id')}
        AND ${scheduleWorkingSql(acc, 'a', today, 't.program_id')}`;
    if (visible.length === 0) throw notFound(NOT_FOUND_TEMPLATE);
    const t = await this.prisma.scheduleTemplate.findUniqueOrThrow({
      where: { id },
      include: { revisions: { orderBy: { revision: 'asc' } } },
    });
    return {
      ...this.toTemplate(t, today),
      revisions: t.revisions.map((r) => ({
        revision: r.revision,
        changeReason: r.changeReason,
        reasonNote: r.reasonNote,
        recordedAt: r.recordedAt.toISOString(),
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Templates: lifecycle
  // -------------------------------------------------------------------------

  createTemplate(
    auth: AuthContext,
    input: CreateTemplateRequest,
    key: string | null,
  ): Promise<IdempotentResult<TemplateCreatedResponse>> {
    return this.write(auth, input.assignmentId, (ctx) =>
      this.idempotency.run(
        ctx.tx,
        { actorUserId: auth.user.id, key, scope: 'POST /schedules/templates', body: input },
        (stored) => templateCreatedResponseSchema.parse(stored),
        async () => {
          const endDate = input.endDate ?? null;
          const problems = ruleProblems({
            weekdays: input.weekdays,
            intervalWeeks: input.intervalWeeks,
            anchorDate: input.anchorDate ?? input.startDate,
            startDate: input.startDate,
            endDate,
          });
          if (problems[0]) throw validation('weekdays', problems[0]);
          this.assertTemplateTimes(input.localStartTime, input.localEndTime, input.endDayOffset);
          this.assertTemplateWithin(ctx, input.startDate, endDate);
          let workLocationId = ctx.assignment.work_location_id;
          if (input.workLocationId !== undefined) {
            workLocationId = input.workLocationId;
            if (workLocationId !== null) {
              const on = input.startDate > ctx.today ? input.startDate : ctx.today;
              await this.checkWorkLocation(ctx, workLocationId, on, 'workLocationId');
            }
          }
          const t = await ctx.tx.scheduleTemplate.create({
            data: {
              assignmentId: ctx.assignment.id,
              personId: ctx.assignment.person_id,
              programId: ctx.assignment.program_id,
              label: input.label ?? null,
              workLocationId,
              weekdays: [...input.weekdays].sort((a, b) => a - b),
              intervalWeeks: input.intervalWeeks,
              anchorDate: toDbDate(input.anchorDate ?? input.startDate),
              startDate: toDbDate(input.startDate),
              endDate: endDate === null ? null : toDbDate(endDate),
              localStartTime: timeToDb(input.localStartTime),
              localEndTime: timeToDb(input.localEndTime),
              endDayOffset: input.endDayOffset,
              selfPrepared: ctx.self,
              createdById: auth.user.id,
              updatedById: auth.user.id,
            },
          });
          await this.recordTemplateRevision(ctx, t, 'CREATED', null);
          await this.auditSchedule(
            ctx,
            'schedule.template.created',
            subjectTemplate(t.id),
            undefined,
            {
              assignmentId: t.assignmentId,
              programId: t.programId,
            },
          );
          return {
            status: 201,
            body: {
              template: this.toTemplate(t, ctx.today),
              preview: this.preview(t, ctx.today, ctx.timeZone),
            },
          };
        },
      ),
    );
  }

  async activateTemplate(
    auth: AuthContext,
    id: string,
    input: ActivateTemplateRequest,
  ): Promise<MaterializeResponse> {
    return this.write(auth, await this.ownerOf('template', id), async (ctx) => {
      const t = await this.lockTemplate(ctx, id);
      if (t.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (t.status !== 'DRAFT') {
        throw new AccessRefusal('CONFLICT', 'Only a draft template can be activated.');
      }
      const end = t.endDate ? fromDbDate(t.endDate) : null;
      const start = fromDbDate(t.startDate);
      const from = start > ctx.today ? start : ctx.today;
      const horizon = addDays(ctx.today, SCHEDULE_HORIZON_DAYS);
      const to = end !== null && end < horizon ? end : horizon;
      const { created, skipped } = await this.materialize(ctx, t, from, to);
      const activated = await ctx.tx.scheduleTemplate.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          materializedThrough: toDbDate(to >= from ? to : addDays(from, -1)),
          revision: { increment: 1 },
          version: { increment: 1 },
          updatedById: auth.user.id,
        },
      });
      await this.recordTemplateRevision(ctx, activated, 'EDITED', null);
      await this.auditSchedule(ctx, 'schedule.template.activated', subjectTemplate(id), undefined, {
        assignmentId: t.assignmentId,
        programId: t.programId,
      });
      await this.auditSchedule(
        ctx,
        'schedule.occurrences.materialized',
        subjectTemplate(id),
        undefined,
        { from, to, count: created.length, skipped: skipped.length },
      );
      return {
        template: this.toTemplate(activated, ctx.today),
        materialized: created.length,
        skipped,
      };
    });
  }

  async extendTemplate(
    auth: AuthContext,
    id: string,
    input: ExtendTemplateRequest,
  ): Promise<MaterializeResponse> {
    return this.write(auth, await this.ownerOf('template', id), async (ctx) => {
      const t = await this.lockTemplate(ctx, id);
      if (t.status !== 'ACTIVE') {
        throw new AccessRefusal('CONFLICT', 'Only an active template can be extended.');
      }
      const limit = addDays(ctx.today, SCHEDULE_HORIZON_DAYS);
      if (input.through > limit) {
        throw validation('through', `must be on or before ${limit} (26 weeks from today)`);
      }
      const mt = t.materializedThrough ? fromDbDate(t.materializedThrough) : null;
      const start = fromDbDate(t.startDate);
      let from = mt !== null ? addDays(mt, 1) : start;
      if (from < ctx.today) from = ctx.today;
      if (from < start) from = start;
      const end = t.endDate ? fromDbDate(t.endDate) : null;
      const to = end !== null && end < input.through ? end : input.through;
      if (to < from) {
        // Already materialized that far: idempotent, nothing written.
        return { template: this.toTemplate(t, ctx.today), materialized: 0, skipped: [] };
      }
      const { created, skipped } = await this.materialize(ctx, t, from, to);
      const extended = await ctx.tx.scheduleTemplate.update({
        where: { id },
        data: {
          materializedThrough: toDbDate(to),
          revision: { increment: 1 },
          version: { increment: 1 },
          updatedById: auth.user.id,
        },
      });
      await this.recordTemplateRevision(ctx, extended, 'EDITED', null);
      await this.auditSchedule(
        ctx,
        'schedule.occurrences.materialized',
        subjectTemplate(id),
        undefined,
        { from, to, count: created.length, skipped: skipped.length },
      );
      return {
        template: this.toTemplate(extended, ctx.today),
        materialized: created.length,
        skipped,
      };
    });
  }

  async updateTemplate(
    auth: AuthContext,
    id: string,
    input: UpdateTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.write(auth, await this.ownerOf('template', id), async (ctx) => {
      const t = await this.lockTemplate(ctx, id);
      if (t.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (t.status !== 'DRAFT' && t.status !== 'ACTIVE') {
        throw new AccessRefusal('CONFLICT', 'Only a draft or active template can be changed.');
      }
      const next = {
        label: input.label !== undefined ? input.label : t.label,
        workLocationId:
          input.workLocationId !== undefined ? input.workLocationId : t.workLocationId,
        weekdays: input.weekdays ? [...input.weekdays].sort((a, b) => a - b) : [...t.weekdays],
        intervalWeeks: input.intervalWeeks ?? t.intervalWeeks,
        anchorDate: input.anchorDate ?? fromDbDate(t.anchorDate),
        startDate: input.startDate ?? fromDbDate(t.startDate),
        endDate:
          input.endDate !== undefined ? input.endDate : t.endDate ? fromDbDate(t.endDate) : null,
        localStartTime: input.localStartTime ?? timeFromDb(t.localStartTime),
        localEndTime: input.localEndTime ?? timeFromDb(t.localEndTime),
        endDayOffset: input.endDayOffset ?? (t.endDayOffset === 1 ? 1 : 0),
      };
      const problems = ruleProblems(this.rule(next));
      if (problems[0]) throw validation('weekdays', problems[0]);
      this.assertTemplateTimes(next.localStartTime, next.localEndTime, next.endDayOffset);
      this.assertTemplateWithin(ctx, next.startDate, next.endDate);
      if (
        input.workLocationId !== undefined &&
        next.workLocationId !== null &&
        next.workLocationId !== t.workLocationId
      ) {
        const on = next.startDate > ctx.today ? next.startDate : ctx.today;
        await this.checkWorkLocation(ctx, next.workLocationId, on, 'workLocationId');
      }
      const mt = t.materializedThrough ? fromDbDate(t.materializedThrough) : null;
      const newMt = mt !== null && next.endDate !== null && next.endDate < mt ? next.endDate : mt;
      const updated = await ctx.tx.scheduleTemplate.update({
        where: { id },
        data: {
          label: next.label,
          workLocationId: next.workLocationId,
          weekdays: next.weekdays,
          intervalWeeks: next.intervalWeeks,
          anchorDate: toDbDate(next.anchorDate),
          startDate: toDbDate(next.startDate),
          endDate: next.endDate === null ? null : toDbDate(next.endDate),
          localStartTime: timeToDb(next.localStartTime),
          localEndTime: timeToDb(next.localEndTime),
          endDayOffset: next.endDayOffset,
          materializedThrough: newMt === null ? null : toDbDate(newMt),
          revision: { increment: 1 },
          version: { increment: 1 },
          updatedById: auth.user.id,
          selfPrepared: ctx.self,
        },
      });
      await this.recordTemplateRevision(ctx, updated, 'EDITED', input.reason);
      let changed = 0;
      let cancelled = 0;
      let created = 0;
      const conflicts: TemplateChangeResponse['conflicts'] = [];
      let skipped: TemplateChangeResponse['skipped'] = [];
      if (t.status === 'ACTIVE') {
        const effectiveFrom =
          input.effectiveFrom && input.effectiveFrom > ctx.today ? input.effectiveFrom : ctx.today;
        const rule = this.rule(next);
        const ruleDates = new Set(expandRule(rule, effectiveFrom, mt ?? effectiveFrom));
        await ctx.tx.$queryRaw`
          SELECT id FROM shift_occurrences
          WHERE template_id = ${id}::uuid AND local_date >= ${effectiveFrom}::date
          ORDER BY id FOR UPDATE`;
        const future = await ctx.tx.shiftOccurrence.findMany({
          where: {
            templateId: id,
            localDate: { gte: toDbDate(effectiveFrom) },
            status: { not: 'CANCELLED' },
            startAt: { gt: ctx.now },
          },
          orderBy: { id: 'asc' },
        });
        const plan: { o: OccurrenceRow; cancel: boolean; duty?: ResolvedDuty }[] = [];
        const regenSkipped: TemplateChangeResponse['skipped'] = [];
        // I4 / review L-b: regenerated duties keep or get the template's location only where it
        // is available on their date, whether or not the location changed.
        const unavailable = await this.unavailableLocationDates(
          ctx,
          next.workLocationId,
          future.map((o) => fromDbDate(o.localDate)),
        );
        for (const o of future) {
          const d = fromDbDate(o.localDate);
          if (o.detached) {
            conflicts.push({ occurrenceId: o.id, localDate: d, reason: 'DETACHED' });
            continue;
          }
          if (!ruleDates.has(d)) {
            plan.push({ o, cancel: true });
            continue;
          }
          let duty;
          try {
            duty = resolveDuty(
              {
                localDate: d,
                localStartTime: next.localStartTime,
                localEndTime: next.localEndTime,
                endDayOffset: next.endDayOffset,
              },
              ctx.timeZone,
            );
          } catch (error) {
            if (!(error instanceof DutyTimeError)) throw error;
            plan.push({ o, cancel: true });
            continue;
          }
          // D5 / S24: a regenerated duty never moves to a start in the past; I4: never to an
          // unavailable location. Such duties stay unchanged and are reported.
          if (duty.startAt <= ctx.now) {
            regenSkipped.push({ localDate: d, problem: STARTED_PROBLEM });
            continue;
          }
          if (unavailable.has(d)) {
            regenSkipped.push({ localDate: d, problem: LOCATION_PROBLEM });
            continue;
          }
          plan.push({ o, cancel: false, duty });
        }
        // Overlap check over the changed intervals (excluding the duties being changed).
        await this.assertNoOverlap(
          ctx,
          plan
            .filter((p) => !p.cancel && p.duty)
            .map((p) => ({
              startAt: p.duty!.startAt,
              endAt: p.duty!.endAt,
              localDate: fromDbDate(p.o.localDate),
            })),
          plan.map((p) => p.o.id),
        );
        for (const p of plan) {
          if (p.cancel) {
            await this.reviseDuty(
              ctx,
              p.o,
              { status: 'CANCELLED' },
              'TEMPLATE_CHANGED',
              input.reason,
            );
            cancelled++;
            continue;
          }
          const duty = p.duty!;
          const same =
            p.o.startAt.getTime() === duty.startAt.getTime() &&
            p.o.endAt.getTime() === duty.endAt.getTime() &&
            timeFromDb(p.o.localStartTime) === next.localStartTime &&
            timeFromDb(p.o.localEndTime) === next.localEndTime &&
            p.o.endDayOffset === next.endDayOffset &&
            p.o.label === next.label &&
            p.o.workLocationId === next.workLocationId;
          if (same) continue;
          await this.reviseDuty(
            ctx,
            p.o,
            {
              localStartTime: timeToDb(next.localStartTime),
              localEndTime: timeToDb(next.localEndTime),
              endDayOffset: next.endDayOffset,
              startAt: duty.startAt,
              endAt: duty.endAt,
              dstFlags: duty.dstFlags,
              label: next.label,
              workLocation: next.workLocationId
                ? { connect: { id: next.workLocationId } }
                : { disconnect: true },
            },
            'TEMPLATE_CHANGED',
            input.reason,
          );
          changed++;
        }
        // Dates the new rule adds within the materialized horizon.
        if (newMt !== null && newMt >= effectiveFrom) {
          const m = await this.materialize(ctx, updated, effectiveFrom, newMt);
          created = m.created.length;
          skipped = m.skipped;
        }
        skipped = [...regenSkipped, ...skipped];
      }
      await this.auditSchedule(
        ctx,
        'schedule.template.changed',
        subjectTemplate(id),
        input.reason,
        {
          assignmentId: t.assignmentId,
          programId: t.programId,
          fields: Object.keys(input).filter(
            (k) => !['version', 'reason', 'effectiveFrom'].includes(k),
          ),
          changed,
          cancelled,
          created,
          conflicts: conflicts.length,
        },
      );
      return {
        template: this.toTemplate(updated, ctx.today),
        changed,
        cancelled,
        created,
        conflicts,
        skipped,
      };
    });
  }

  async endTemplate(
    auth: AuthContext,
    id: string,
    input: EndTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.write(auth, await this.ownerOf('template', id), async (ctx) => {
      const t = await this.lockTemplate(ctx, id);
      if (t.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (t.status !== 'ACTIVE' && t.status !== 'ENDED') {
        throw new AccessRefusal(
          'CONFLICT',
          'Only an active template can be ended. Cancel a draft template instead.',
        );
      }
      if (input.endDate < fromDbDate(t.startDate)) {
        throw validation('endDate', 'must not be before the start date');
      }
      const current = t.endDate ? fromDbDate(t.endDate) : null;
      if (t.status === 'ENDED' && current !== null && input.endDate >= current) {
        throw new AccessRefusal('CONFLICT', 'The template already ends on or before that date.');
      }
      await ctx.tx.$queryRaw`
        SELECT id FROM shift_occurrences
        WHERE template_id = ${id}::uuid AND local_date > ${input.endDate}::date
        ORDER BY id FOR UPDATE`;
      const later = await ctx.tx.shiftOccurrence.findMany({
        where: {
          templateId: id,
          localDate: { gt: toDbDate(input.endDate) },
          status: { not: 'CANCELLED' },
        },
        orderBy: { id: 'asc' },
      });
      // Past and started duties are never changed (ARCH §2.2): end after them.
      if (later.some((o) => o.startAt <= ctx.now)) {
        throw new AccessRefusal(
          'CONFLICT',
          'A duty after that date has already started. Choose a later end date.',
        );
      }
      for (const o of later) {
        await this.reviseDuty(ctx, o, { status: 'CANCELLED' }, 'TEMPLATE_CHANGED', input.reason);
      }
      const mt = t.materializedThrough ? fromDbDate(t.materializedThrough) : null;
      const ended = await ctx.tx.scheduleTemplate.update({
        where: { id },
        data: {
          status: 'ENDED',
          endDate: toDbDate(input.endDate),
          materializedThrough:
            mt !== null && mt > input.endDate ? toDbDate(input.endDate) : t.materializedThrough,
          revision: { increment: 1 },
          version: { increment: 1 },
          updatedById: auth.user.id,
        },
      });
      await this.recordTemplateRevision(ctx, ended, 'EDITED', input.reason);
      await this.auditSchedule(ctx, 'schedule.template.ended', subjectTemplate(id), input.reason, {
        assignmentId: t.assignmentId,
        programId: t.programId,
        endDate: input.endDate,
        cancelled: later.length,
      });
      return {
        template: this.toTemplate(ended, ctx.today),
        changed: 0,
        cancelled: later.length,
        created: 0,
        conflicts: [],
        skipped: [],
      };
    });
  }

  async cancelTemplate(
    auth: AuthContext,
    id: string,
    input: CancelTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.write(auth, await this.ownerOf('template', id), async (ctx) => {
      const t = await this.lockTemplate(ctx, id);
      if (t.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (t.status === 'CANCELLED') {
        throw new AccessRefusal('CONFLICT', 'The template is already cancelled.');
      }
      await ctx.tx.$queryRaw`
        SELECT id FROM shift_occurrences WHERE template_id = ${id}::uuid ORDER BY id FOR UPDATE`;
      const duties = await ctx.tx.shiftOccurrence.findMany({
        where: { templateId: id, status: { not: 'CANCELLED' } },
        orderBy: { id: 'asc' },
      });
      // Entered in error (ARCH §4.1): only before anything was published or worked.
      if (duties.some((o) => o.publishedRevision !== null || o.startAt <= ctx.now)) {
        throw new AccessRefusal(
          'CONFLICT',
          'This template has published or started duties. End it instead of cancelling it.',
        );
      }
      for (const o of duties) {
        await this.reviseDuty(ctx, o, { status: 'CANCELLED' }, 'CANCELLED', input.reason);
      }
      const done = await ctx.tx.scheduleTemplate.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          revision: { increment: 1 },
          version: { increment: 1 },
          updatedById: auth.user.id,
        },
      });
      await this.recordTemplateRevision(ctx, done, 'CANCELLED', input.reason);
      await this.auditSchedule(
        ctx,
        'schedule.template.cancelled',
        subjectTemplate(id),
        input.reason,
        {
          assignmentId: t.assignmentId,
          programId: t.programId,
          cancelled: duties.length,
        },
      );
      return {
        template: this.toTemplate(done, ctx.today),
        changed: 0,
        cancelled: duties.length,
        created: 0,
        conflicts: [],
        skipped: [],
      };
    });
  }

  // -------------------------------------------------------------------------
  // Occurrences: writes
  // -------------------------------------------------------------------------

  createOccurrence(
    auth: AuthContext,
    input: CreateOccurrenceRequest,
    key: string | null,
  ): Promise<IdempotentResult<ShiftOccurrence>> {
    return this.write(auth, input.assignmentId, (ctx) =>
      this.idempotency.run(
        ctx.tx,
        { actorUserId: auth.user.id, key, scope: 'POST /schedules/occurrences', body: input },
        (stored) => shiftOccurrenceSchema.parse(stored),
        async () => {
          let template: TemplateRow | null = null;
          if (input.templateId) {
            template = await this.lockTemplate(ctx, input.templateId);
            const templateEnd = template.endDate ? fromDbDate(template.endDate) : null;
            if (template.status === 'CANCELLED' || template.status === 'ENDED') {
              throw validation('templateId', 'must be a draft or active template');
            }
            if (
              input.localDate < fromDbDate(template.startDate) ||
              (templateEnd !== null && input.localDate > templateEnd)
            ) {
              throw validation('localDate', 'must lie within the template’s dates');
            }
            await this.assertAddableDate(ctx, template, input.localDate);
          }
          const duty: NewDuty = {
            localDate: input.localDate,
            localStartTime: input.localStartTime,
            localEndTime: input.localEndTime,
            endDayOffset: input.endDayOffset,
            label: input.label ?? template?.label ?? null,
            workLocationId:
              input.workLocationId !== undefined
                ? input.workLocationId
                : (template?.workLocationId ?? ctx.assignment.work_location_id),
          };
          const [o] = await this.createDuties(
            ctx,
            [duty],
            input.reason,
            'localDate',
            input.workLocationId,
            input.backfill === true,
          );
          if (!o) throw new Error('duty not created');
          await this.assertOneOffEligible(
            ctx,
            [o.id],
            input.acknowledgeWarnings,
            input.eligibilityAcknowledgementReason,
          );
          if (template) {
            await ctx.tx.scheduleException.create({
              data: {
                occurrenceId: o.id,
                templateId: template.id,
                occurrenceDate: o.localDate,
                category: 'ADDED_DATE',
                reasonNote: redactFreeText(input.reason).slice(0, 500),
                occurrenceRevision: o.revision,
                actorUserId: auth.user.id,
              },
            });
            await this.auditSchedule(
              ctx,
              'schedule.exception.recorded',
              subjectOccurrence(o.id),
              input.reason,
              {
                templateId: template.id,
                category: 'ADDED_DATE',
              },
            );
          }
          return { status: 201, body: this.toOccurrence(o, 'working', ctx.now) };
        },
      ),
    );
  }

  bulkCreateOccurrences(
    auth: AuthContext,
    input: BulkOccurrencesRequest,
    key: string | null,
  ): Promise<IdempotentResult<BulkOccurrencesResponse>> {
    return this.write(auth, input.assignmentId, (ctx) =>
      this.idempotency.run(
        ctx.tx,
        { actorUserId: auth.user.id, key, scope: 'POST /schedules/occurrences/bulk', body: input },
        (stored) => bulkOccurrencesResponseSchema.parse(stored),
        async () => {
          const created = await this.createDuties(
            ctx,
            input.items.map((i) => ({
              localDate: i.localDate,
              localStartTime: i.localStartTime,
              localEndTime: i.localEndTime,
              endDayOffset: i.endDayOffset,
              label: i.label ?? null,
              workLocationId:
                input.workLocationId !== undefined
                  ? input.workLocationId
                  : ctx.assignment.work_location_id,
            })),
            input.reason,
            'items',
            input.workLocationId,
            input.backfill === true,
          );
          await this.assertOneOffEligible(
            ctx,
            created.map((o) => o.id),
            input.acknowledgeWarnings,
            input.eligibilityAcknowledgementReason,
          );
          return {
            status: 201,
            body: { created: created.length, occurrenceIds: created.map((o) => o.id) },
          };
        },
      ),
    );
  }

  /**
   * Batch 3.4A (ARCHITECTURE §6.4, Scenario F; R3): once eligibility enforcement is active, a
   * one-off duty (including unscheduled coverage on a substitute's assignment) is refused
   * (`422 NOT_ELIGIBLE`) when its holder fails a blocking or unclassified requirement on its
   * dates, and needs `acknowledgeWarnings` for advisory and expiring findings (`409
   * WARNINGS_UNACKNOWLEDGED`). Evaluated inside the transaction, after the insert, at the
   * duties' own dates; a refusal rolls everything back. Before activation nothing changes
   * (R11.4); publication evaluates every duty again (S35).
   */
  private async assertOneOffEligible(
    ctx: WriteContext,
    ids: string[],
    acknowledge: readonly string[] | undefined,
    acknowledgementReason: string | undefined,
  ): Promise<void> {
    const tx = ctx.tx;
    if (ids.length === 0 || !(await enforcementActive(tx))) return;
    const evaluated = await evaluateDuties(tx, ids);
    const outcome = eligibilityOutcome(evaluated, true);
    const findings = evaluated.flatMap((d) => findingsOf(d));
    if (outcome.problems.length > 0) {
      const failing = new Set(outcome.problems.map((p) => `${p.subjectId}|${p.requirementId}`));
      throw new AppException('NOT_ELIGIBLE', {
        detail:
          'The holder does not meet a mandatory eligibility requirement on the duty dates. Nothing was created.',
        schedule: {
          eligibilityFindings: findings.filter((f) =>
            failing.has(`${f.occurrenceId}|${f.requirementId}`),
          ),
        },
      });
    }
    const acknowledged = new Set(acknowledge ?? []);
    const missing = outcome.warnings.filter((w) => !acknowledged.has(w.code));
    if (missing.length > 0) {
      throw new AppException('WARNINGS_UNACKNOWLEDGED', {
        detail:
          'Acknowledge the listed eligibility warnings (acknowledgeWarnings) and try again. Nothing was created.',
        schedule: { publicationWarnings: missing, eligibilityFindings: findings },
      });
    }
    if (outcome.warnings.length === 0) return;
    // Security review M1 (R3.2): an acknowledgement needs a reason, recorded in the audit trail.
    if (!acknowledgementReason) {
      throw validation(
        'eligibilityAcknowledgementReason',
        'is required when eligibility warnings are acknowledged',
      );
    }
    for (const id of ids) {
      await this.auditSchedule(
        ctx,
        'schedule.eligibility.acknowledged',
        subjectOccurrence(id),
        acknowledgementReason,
        {
          codes: outcome.warnings.filter((w) => w.subjectIds.includes(id)).map((w) => w.code),
        },
      );
    }
  }

  /** One-off duties (S23): validated, overlap-checked, inserted and audited one by one. */
  private async createDuties(
    ctx: WriteContext,
    duties: NewDuty[],
    reason: string,
    path: string,
    explicitLocation: string | null | undefined,
    backfill: boolean,
  ): Promise<OccurrenceRow[]> {
    const resolved = [];
    for (const [index, d] of duties.entries()) {
      const where = duties.length > 1 ? `${path}.${index}` : path;
      if (!this.within(ctx, d.localDate)) {
        throw validation(
          where,
          'the duty’s date (its start’s local date) must lie within the assignment’s dates',
        );
      }
      const r = this.resolve(ctx, d, where);
      resolved.push({
        ...d,
        startAt: r.startAt,
        endAt: r.endAt,
        dstFlags: r.dstFlags,
        templateId: null,
      });
    }
    if (explicitLocation) {
      for (const d of duties) {
        await this.checkWorkLocation(ctx, explicitLocation, d.localDate, 'workLocationId');
      }
    } else if (explicitLocation === undefined) {
      // I4: a location defaulted from the template or the assignment is checked as strictly
      // as an explicit one, for every duty date (one query per distinct location).
      const byLocation = new Map<string, string[]>();
      for (const d of duties) {
        if (d.workLocationId === null) continue;
        byLocation.set(d.workLocationId, [
          ...(byLocation.get(d.workLocationId) ?? []),
          d.localDate,
        ]);
      }
      for (const [locationId, dates] of byLocation) {
        const bad = await this.unavailableLocationDates(ctx, locationId, dates);
        const first = [...bad].sort()[0];
        if (first) {
          throw validation(
            'workLocationId',
            `the default work location is not active for the program on ${first}; choose a location explicitly or none`,
          );
        }
      }
    }
    // D5 (owner decision 2026-11-09): a duty that would already have started is history. It is
    // refused unless the request is an explicit, audited backfill by an organization-scope
    // manager who is not the duty holder. It records nothing else (no attendance, no hours).
    const historical = resolved.filter((d) => d.startAt <= ctx.now);
    const earliest = historical.map((d) => d.localDate).sort()[0];
    if (earliest !== undefined) this.assertBackfill(ctx, backfill, earliest);
    await this.assertNoOverlap(ctx, resolved, []);
    const created = await this.insertDuties(ctx, resolved, 'CREATED', reason);
    for (const o of created) {
      await this.auditSchedule(
        ctx,
        'schedule.occurrence.created',
        subjectOccurrence(o.id),
        reason,
        {
          assignmentId: o.assignmentId,
          programId: o.programId,
          revision: o.revision,
          origin: o.origin,
          dstFlags: o.dstFlags,
          backfill: o.startAt <= ctx.now,
        },
      );
    }
    return created;
  }

  /**
   * Owner decision D3 (2026-11-09): an `ADDED_DATE` is a date OUTSIDE the template's rule. The
   * template row is already locked `FOR UPDATE`, so concurrent additions to it are serialized.
   * 1. A non-cancelled duty of the template on that date (materialized, or added earlier) →
   *    `409 OCCURRENCE_ALREADY_SCHEDULED`.
   * 2. A date the rule produces → refused even before materialization (`400`): rule dates come
   *    from the template, never from a manual addition.
   * 3. An individually cancelled (detached) duty on that date, or an earlier added date that
   *    was cancelled → refused (`409 CONFLICT`): never silently restored.
   * 4. Otherwise allowed, within the template's dates (checked by the caller) and subject to
   *    every ordinary check (authorization, assignment, location, overlap, backfill).
   */
  private async assertAddableDate(ctx: WriteContext, t: TemplateRow, date: string): Promise<void> {
    const rows = await ctx.tx.$queryRaw<{ live: boolean; cancelled_individually: boolean }[]>`
      SELECT o.status <> 'CANCELLED' AS live,
             (o.status = 'CANCELLED' AND (o.detached OR o.template_id IS NULL)) AS cancelled_individually
      FROM shift_occurrences o
      WHERE o.assignment_id = ${ctx.assignment.id}::uuid AND o.local_date = ${date}::date
        AND (o.template_id = ${t.id}::uuid
             OR EXISTS (SELECT 1 FROM schedule_exceptions e
                        WHERE e.occurrence_id = o.id AND e.template_id = ${t.id}::uuid
                          AND e.category = 'ADDED_DATE'))
      ORDER BY o.id FOR UPDATE OF o`;
    if (rows.some((r) => r.live)) {
      throw new AccessRefusal(
        'OCCURRENCE_ALREADY_SCHEDULED',
        `This template already has a duty on ${date}. Edit that duty instead of adding the date.`,
      );
    }
    const rule = this.rule({
      weekdays: t.weekdays,
      intervalWeeks: t.intervalWeeks,
      anchorDate: fromDbDate(t.anchorDate),
      startDate: fromDbDate(t.startDate),
      endDate: t.endDate ? fromDbDate(t.endDate) : null,
    });
    if (expandRule(rule, date, date).includes(date)) {
      throw validation(
        'localDate',
        'the template’s recurrence rule already includes this date; an added date must be outside the rule',
      );
    }
    if (rows.some((r) => r.cancelled_individually)) {
      throw new AccessRefusal(
        'CONFLICT',
        `The template's duty on ${date} was cancelled individually; it is not restored by adding the date.`,
      );
    }
  }

  /** D5: creating a duty in the past needs `backfill: true`, organization scope, not self. */
  private assertBackfill(ctx: WriteContext, backfill: boolean, localDate: string): void {
    if (!backfill) {
      throw new AccessRefusal(
        'OCCURRENCE_STARTED',
        `A duty on ${localDate} would already have started. Historical duties are created only as an explicit backfill by an organization-wide schedule manager.`,
      );
    }
    if (!ctx.acc.manage.org) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Only an organization-wide schedule manager can backfill historical duties.',
        {
          action: 'access.denied',
          subject: { type: 'assignment', id: ctx.assignment.id },
          details: { required: ['schedules.manage'], where: 'schedule:backfill' },
        },
      );
    }
    if (ctx.self) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot backfill duties of your own assignment. Ask another manager.',
        {
          action: 'access.denied',
          subject: { type: 'assignment', id: ctx.assignment.id },
          details: { required: ['schedules.manage'], where: 'schedule:own_backfill' },
        },
      );
    }
  }

  /**
   * S24: a started duty (start ≤ now), or an edit that would move a duty's start to or before
   * now, is an exception: `exception: true`, an organization-scope manager, and never the duty
   * holder (R6/S39: one's own schedule is draft-only; security review M1, M2).
   */
  private assertEditable(
    ctx: WriteContext,
    startAt: Date,
    occurrenceId: string,
    exception: boolean | undefined,
  ) {
    if (startAt > ctx.now) return;
    if (!exception) {
      throw new AccessRefusal(
        'OCCURRENCE_STARTED',
        'This duty has already started. Ordinary edits are refused; record an exception instead.',
      );
    }
    if (!ctx.acc.manage.org) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Only an organization-wide schedule manager can record an exception for a started duty.',
        {
          action: 'access.denied',
          subject: { type: 'shift_occurrence', id: occurrenceId },
          details: { required: ['schedules.manage'], where: 'schedule:started_exception' },
        },
      );
    }
    if (ctx.self) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot record an exception for your own duty. Ask another manager.',
        {
          action: 'access.denied',
          subject: { type: 'shift_occurrence', id: occurrenceId },
          details: { required: ['schedules.manage'], where: 'schedule:own_exception' },
        },
      );
    }
  }

  async updateOccurrence(
    auth: AuthContext,
    id: string,
    input: UpdateOccurrenceRequest,
  ): Promise<ShiftOccurrence> {
    return this.write(auth, await this.ownerOf('occurrence', id), async (ctx) => {
      const o = await this.lockOccurrence(ctx, id);
      if (o.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (o.status === 'CANCELLED') {
        throw new AccessRefusal('CONFLICT', 'A cancelled duty cannot be changed.');
      }
      if (o.slotId !== null) {
        // Batch 3.1B (R13): a slot duty takes its time and place from its responsibility slot;
        // change it through the timetable (cancelling it here removes the holder).
        throw new AccessRefusal(
          'CONFLICT',
          'This duty belongs to a responsibility slot. Change it through the timetable.',
        );
      }
      this.assertEditable(ctx, o.startAt, o.id, input.exception);
      const next: NewDuty = {
        localDate: fromDbDate(o.localDate),
        localStartTime: input.localStartTime ?? timeFromDb(o.localStartTime),
        localEndTime: input.localEndTime ?? timeFromDb(o.localEndTime),
        endDayOffset: input.endDayOffset ?? (o.endDayOffset === 1 ? 1 : 0),
        label: input.label !== undefined ? input.label : o.label,
        workLocationId:
          input.workLocationId !== undefined ? input.workLocationId : o.workLocationId,
      };
      const timesChanged =
        next.localStartTime !== timeFromDb(o.localStartTime) ||
        next.localEndTime !== timeFromDb(o.localEndTime) ||
        next.endDayOffset !== o.endDayOffset;
      const locationChanged = next.workLocationId !== o.workLocationId;
      const labelChanged = next.label !== o.label;
      if (!timesChanged && !locationChanged && !labelChanged) {
        return this.toOccurrence(o, 'working', ctx.now);
      }
      // I4 / review L-b: every rewrite re-checks the location it keeps, not only a new one.
      if (next.workLocationId !== null) {
        await this.checkWorkLocation(ctx, next.workLocationId, next.localDate, 'workLocationId');
      }
      const r = this.resolve(ctx, next, 'localEndTime');
      // Moving a future duty's start to or before now is an exception too (review M1).
      this.assertEditable(ctx, r.startAt, o.id, input.exception);
      await this.assertNoOverlap(
        ctx,
        [{ startAt: r.startAt, endAt: r.endAt, localDate: next.localDate }],
        [o.id],
      );
      await assertCoverageFits(ctx.tx, o.id, r.startAt, r.endAt);
      const isTemplateDuty = o.templateId !== null;
      const asException = o.startAt <= ctx.now || r.startAt <= ctx.now;
      const reason: ScheduleChangeReason = asException || isTemplateDuty ? 'EXCEPTION' : 'EDITED';
      const updated = await this.reviseDuty(
        ctx,
        o,
        {
          localStartTime: timeToDb(next.localStartTime),
          localEndTime: timeToDb(next.localEndTime),
          endDayOffset: next.endDayOffset,
          startAt: r.startAt,
          endAt: r.endAt,
          dstFlags: r.dstFlags,
          label: next.label,
          workLocation: next.workLocationId
            ? { connect: { id: next.workLocationId } }
            : { disconnect: true },
          // Individually changed: later template edits leave it alone (ARCH §2.3).
          ...(isTemplateDuty ? { detached: true } : {}),
        },
        reason,
        input.reason,
      );
      if (isTemplateDuty && o.templateId) {
        const categories = [
          ...(timesChanged ? (['TIME_CHANGED'] as const) : []),
          ...(locationChanged ? (['LOCATION_CHANGED'] as const) : []),
        ];
        for (const category of categories) {
          await ctx.tx.scheduleException.create({
            data: {
              occurrenceId: o.id,
              templateId: o.templateId,
              occurrenceDate: o.localDate,
              category,
              reasonNote: redactFreeText(input.reason).slice(0, 500),
              occurrenceRevision: updated.revision,
              actorUserId: auth.user.id,
            },
          });
          await this.auditSchedule(
            ctx,
            'schedule.exception.recorded',
            subjectOccurrence(o.id),
            input.reason,
            {
              templateId: o.templateId,
              category,
            },
          );
        }
      }
      await this.auditSchedule(
        ctx,
        'schedule.occurrence.changed',
        subjectOccurrence(o.id),
        input.reason,
        {
          assignmentId: o.assignmentId,
          programId: o.programId,
          revision: updated.revision,
          origin: o.origin,
          fields: [
            ...(timesChanged ? ['times'] : []),
            ...(locationChanged ? ['workLocationId'] : []),
            ...(labelChanged ? ['label'] : []),
          ],
          dstFlags: updated.dstFlags,
          exception: o.startAt <= ctx.now,
        },
      );
      return this.toOccurrence(updated, 'working', ctx.now);
    });
  }

  async cancelOccurrence(
    auth: AuthContext,
    id: string,
    input: CancelOccurrenceRequest,
  ): Promise<ShiftOccurrence> {
    return this.write(auth, await this.ownerOf('occurrence', id), async (ctx) => {
      const o = await this.lockOccurrence(ctx, id);
      if (o.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (o.status === 'CANCELLED') {
        throw new AccessRefusal('CONFLICT', 'The duty is already cancelled.');
      }
      // Owner decisions (PR #28 reviews): a slot holder is removed or replaced through the
      // timetable only, which keeps the change atomic, its succession history and its
      // organization-managed and D6 checks. Once the SLOT has started (RM3-C: also a JOINT
      // holder's later sub-interval duty), a slot duty can be cancelled only as the 3.1A
      // organization-scope exception (exception flag, organization scope, not one's own).
      // No extra lock for the slot read: the duty row is locked FOR UPDATE above, and every
      // timetable write to this slot locks all its live duties first.
      let effectiveStart = o.startAt;
      if (o.slotId !== null) {
        const slot = await ctx.tx.$queryRaw<{ management: string; start_at: Date }[]>`
          SELECT management::text AS management, start_at FROM responsibility_slots
          WHERE id = ${o.slotId}::uuid`;
        const slotStart = slot[0]?.start_at ?? o.startAt;
        if (slotStart > ctx.now) {
          throw new AccessRefusal(
            'CONFLICT',
            'This duty belongs to a responsibility slot. Change its holders through the timetable.',
          );
        }
        effectiveStart = slotStart < o.startAt ? slotStart : o.startAt;
        this.assertEditable(ctx, effectiveStart, o.id, input.exception);
        // An organization-managed slot also needs organization-wide workforce.read, as for
        // every change to it (R-M3). (Unreachable under B13-4, which ties the two scopes:
        // defence in depth.)
        if (slot[0]?.management === 'ORGANIZATION' && !ctx.acc.workforceRead.org) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'This slot is organization-managed: only an organization-wide schedule manager can change it.',
            {
              action: 'access.denied',
              subject: { type: 'shift_occurrence', id: o.id },
              details: {
                required: ['schedules.manage', 'workforce.read'],
                where: 'schedule:organization_managed_slot',
              },
            },
          );
        }
      } else {
        this.assertEditable(ctx, o.startAt, o.id, input.exception);
      }
      const isTemplateDuty = o.templateId !== null;
      const updated = await this.reviseDuty(
        ctx,
        o,
        { status: 'CANCELLED', ...(isTemplateDuty ? { detached: true } : {}) },
        'CANCELLED',
        input.reason,
        input.reasonCategory,
      );
      // Batch 3.4B (SA43): its requests are cancelled and its coverage released or cancelled,
      // pending with the duty's cancellation (they publish together).
      const cascade = await cancelDutyCoverage(ctx.tx, ctx.auth.user.id, [o.id], 'DUTY_CANCELLED');
      if (isTemplateDuty && o.templateId) {
        await ctx.tx.scheduleException.create({
          data: {
            occurrenceId: o.id,
            templateId: o.templateId,
            occurrenceDate: o.localDate,
            category: 'CANCELLED_DATE',
            cancellationCategory: input.reasonCategory,
            reasonNote: redactFreeText(input.reason).slice(0, 500),
            occurrenceRevision: updated.revision,
            actorUserId: auth.user.id,
          },
        });
        await this.auditSchedule(
          ctx,
          'schedule.exception.recorded',
          subjectOccurrence(o.id),
          input.reason,
          {
            templateId: o.templateId,
            category: 'CANCELLED_DATE',
            cancellationCategory: input.reasonCategory,
          },
        );
      }
      await this.auditSchedule(
        ctx,
        'schedule.occurrence.cancelled',
        subjectOccurrence(o.id),
        input.reason,
        {
          assignmentId: o.assignmentId,
          programId: o.programId,
          revision: updated.revision,
          origin: o.origin,
          cancellationCategory: input.reasonCategory,
          exception: effectiveStart <= ctx.now,
          coverageRequestsCancelled: cascade.requirements,
          coverageReleased: cascade.released,
          coverageCancelled: cascade.cancelled,
        },
      );
      return this.toOccurrence(updated, 'working', ctx.now);
    });
  }

  // -------------------------------------------------------------------------
  // Batch 3.2 helpers (publication service)
  // -------------------------------------------------------------------------

  /** Runs `work` on one duty under the write path's locks (the duty itself `FOR UPDATE`). */
  async withOccurrence<T>(
    auth: AuthContext,
    id: string,
    work: (ctx: WriteContext, o: OccurrenceRow) => Promise<T>,
  ): Promise<T> {
    return this.write(auth, await this.ownerOf('occurrence', id), async (ctx) =>
      work(ctx, await this.lockOccurrence(ctx, id)),
    );
  }

  /** The started-duty rule (S24): ordinary changes refused; exception at organization scope. */
  assertStartedRule(
    ctx: WriteContext,
    startAt: Date,
    occurrenceId: string,
    exception: boolean | undefined,
  ): void {
    this.assertEditable(ctx, startAt, occurrenceId, exception);
  }

  /**
   * A new revision restoring the published revision's values (reason `DISCARDED`). The duty
   * stays detached from its template if it already was (a later template change does not
   * silently overwrite it).
   */
  async reviseFromPublished(
    ctx: WriteContext,
    o: OccurrenceRow,
    published: RevisionRow,
    note: string | null,
  ): Promise<OccurrenceRow> {
    return this.reviseDuty(
      ctx,
      o,
      {
        workLocation: published.workLocationId
          ? { connect: { id: published.workLocationId } }
          : { disconnect: true },
        localStartTime: published.localStartTime,
        localEndTime: published.localEndTime,
        endDayOffset: published.endDayOffset,
        startAt: published.startAt,
        endAt: published.endAt,
        dstFlags: published.dstFlags,
        label: published.label,
        status: published.status,
      },
      'DISCARDED',
      note,
    );
  }

  workingView(o: OccurrenceRow, now: Date): ShiftOccurrence {
    return this.toOccurrence(o, 'working', now);
  }

  // -------------------------------------------------------------------------
  // Occurrences: reads
  // -------------------------------------------------------------------------

  private toOccurrence(
    o: OccurrenceRow,
    view: 'working' | 'published',
    now: Date,
  ): ShiftOccurrence {
    return {
      id: o.id,
      assignmentId: o.assignmentId,
      personId: o.personId,
      programId: o.programId,
      positionId: o.positionId,
      workLocationId: o.workLocationId,
      templateId: o.templateId,
      slotId: o.slotId,
      succeedsOccurrenceId: o.succeedsOccurrenceId,
      origin: o.origin,
      localDate: fromDbDate(o.localDate),
      localStartTime: timeFromDb(o.localStartTime),
      localEndTime: timeFromDb(o.localEndTime),
      endDayOffset: o.endDayOffset === 1 ? 1 : 0,
      startAt: o.startAt.toISOString(),
      endAt: o.endAt.toISOString(),
      dstFlags: o.dstFlags as ShiftOccurrence['dstFlags'],
      label: o.label,
      detached: o.detached,
      status: o.status,
      selfPrepared: o.selfPrepared,
      revision: o.revision,
      publishedRevision: o.publishedRevision,
      pending: o.publishedRevision !== o.revision,
      started: o.startAt <= now,
      view,
      createdAt: o.createdAt.toISOString(),
      updatedAt: o.updatedAt.toISOString(),
      version: o.version,
    };
  }

  /** A published-only reader's view: the published revision's values (Batch 3.2 onwards). */
  private publishedView(o: OccurrenceRow, r: RevisionRow, now: Date): ShiftOccurrence {
    return this.toOccurrence(
      {
        ...o,
        workLocationId: r.workLocationId,
        localStartTime: r.localStartTime,
        localEndTime: r.localEndTime,
        endDayOffset: r.endDayOffset,
        startAt: r.startAt,
        endAt: r.endAt,
        dstFlags: r.dstFlags,
        label: r.label,
        detached: r.detached,
        status: r.status,
        selfPrepared: false,
        revision: r.revision,
      },
      'published',
      now,
    );
  }

  private async project(
    rows: { id: string; working: boolean }[],
    now: Date,
  ): Promise<ShiftOccurrence[]> {
    if (rows.length === 0) return [];
    const full = await this.prisma.shiftOccurrence.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    const byId = new Map(full.map((o) => [o.id, o]));
    const publishedKeys = rows
      .filter((r) => !r.working)
      .map((r) => byId.get(r.id))
      .filter((o): o is OccurrenceRow => !!o && o.publishedRevision !== null);
    const published = publishedKeys.length
      ? await this.prisma.shiftOccurrenceRevision.findMany({
          where: {
            OR: publishedKeys.map((o) => ({
              occurrenceId: o.id,
              revision: o.publishedRevision ?? 0,
            })),
          },
        })
      : [];
    const pubById = new Map(published.map((r) => [r.occurrenceId, r]));
    const out: ShiftOccurrence[] = [];
    for (const r of rows) {
      const o = byId.get(r.id);
      if (!o) continue;
      if (r.working) out.push(this.toOccurrence(o, 'working', now));
      else {
        const p = pubById.get(o.id);
        if (p) out.push(this.publishedView(o, p, now));
      }
    }
    return out;
  }

  async listOccurrences(
    auth: AuthContext,
    query: OccurrenceListQuery,
  ): Promise<OccurrenceListResponse> {
    if (daysBetween(query.from, query.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'The request query is invalid.',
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
    const { acc, today, now } = await this.readAccess(auth);
    const working = scheduleWorkingSql(acc, 'a', today, 'o.program_id');
    const conditions: Prisma.Sql[] = [
      Prisma.sql`o.local_date BETWEEN ${query.from}::date AND ${query.to}::date`,
      scheduleVisibleSql(acc, 'a', today, 'o.program_id'),
      Prisma.sql`(${working} OR o.published_revision IS NOT NULL)`,
    ];
    if (query.programId) conditions.push(Prisma.sql`o.program_id = ${query.programId}::uuid`);
    if (query.personId) conditions.push(Prisma.sql`o.person_id = ${query.personId}::uuid`);
    if (query.assignmentId)
      conditions.push(Prisma.sql`o.assignment_id = ${query.assignmentId}::uuid`);
    if (query.templateId) conditions.push(Prisma.sql`o.template_id = ${query.templateId}::uuid`);
    if (query.status) conditions.push(Prisma.sql`o.status = ${query.status}::occurrence_status`);
    if (query.pending === 'true') {
      conditions.push(Prisma.sql`o.published_revision IS DISTINCT FROM o.revision AND ${working}`);
    }
    if (query.cursor) {
      const c = decodeCursor(query.cursor);
      if (!c) {
        throw new AppException('VALIDATION_FAILED', {
          detail: 'The request query is invalid.',
          errors: [
            { location: 'query', path: 'cursor', code: 'custom', message: 'invalid cursor' },
          ],
        });
      }
      conditions.push(
        Prisma.sql`(o.local_date, o.start_at, o.id) > (${c.date}::date, ${c.start}::timestamptz, ${c.id}::uuid)`,
      );
    }
    const rows = await this.prisma.$queryRaw<
      { id: string; working: boolean; local_date: Date; start_at: Date }[]
    >`
      SELECT o.id, ${working} AS working, o.local_date, o.start_at
      FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY o.local_date, o.start_at, o.id
      LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: await this.project(page, now),
      nextCursor:
        rows.length > query.limit && last
          ? encodeCursor(fromDbDate(last.local_date), last.start_at.toISOString(), last.id)
          : null,
    };
  }

  private async visibleOccurrence(
    auth: AuthContext,
    id: string,
  ): Promise<{ working: boolean; now: Date }> {
    const { acc, today, now } = await this.readAccess(auth);
    const rows = await this.prisma.$queryRaw<{ working: boolean; published: boolean }[]>`
      SELECT ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')} AS working,
             (o.published_revision IS NOT NULL) AS published
      FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
      WHERE o.id = ${id}::uuid AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')}`;
    const r = rows[0];
    if (!r || (!r.working && !r.published)) throw notFound(NOT_FOUND_OCCURRENCE);
    return { working: r.working, now };
  }

  async getOccurrence(auth: AuthContext, id: string): Promise<ShiftOccurrence> {
    const { working, now } = await this.visibleOccurrence(auth, id);
    const [o] = await this.project([{ id, working }], now);
    if (!o) throw notFound(NOT_FOUND_OCCURRENCE);
    return o;
  }

  async occurrenceRevisions(auth: AuthContext, id: string): Promise<OccurrenceRevisionsResponse> {
    const { working } = await this.visibleOccurrence(auth, id);
    const o = await this.prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
    const revisions = await this.prisma.shiftOccurrenceRevision.findMany({
      where: working
        ? { occurrenceId: id }
        : { occurrenceId: id, revision: o.publishedRevision ?? 0 },
      orderBy: { revision: 'asc' },
    });
    return {
      items: revisions.map((r) => ({
        revision: r.revision,
        localDate: fromDbDate(r.localDate),
        localStartTime: timeFromDb(r.localStartTime),
        localEndTime: timeFromDb(r.localEndTime),
        endDayOffset: r.endDayOffset === 1 ? 1 : 0,
        startAt: r.startAt.toISOString(),
        endAt: r.endAt.toISOString(),
        dstFlags: r.dstFlags as ShiftOccurrence['dstFlags'],
        label: r.label,
        workLocationId: r.workLocationId,
        detached: r.detached,
        status: r.status,
        changeReason: r.changeReason,
        // Review L-a: like the reason note, only for managers (working access).
        cancellationCategory: working ? r.cancellationCategory : null,
        reasonNote: working ? r.reasonNote : null,
        recordedAt: r.recordedAt.toISOString(),
      })),
    };
  }
}

const subjectTemplate = (id: string) => ({ type: 'schedule_template' as const, id });
const subjectOccurrence = (id: string) => ({ type: 'shift_occurrence' as const, id });

function encodeCursor(date: string, start: string, id: string): string {
  return Buffer.from(`${date}|${start}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(value: string): { date: string; start: string; id: string } | null {
  const text = Buffer.from(value, 'base64url').toString('utf8');
  const m =
    /^(\d{4}-\d{2}-\d{2})\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      text,
    );
  if (!m) return null;
  const [, date, start, id] = m as unknown as [string, string, string, string];
  // Reject values PostgreSQL would refuse (security review L3): real dates and instants only.
  const day = new Date(`${date}T00:00:00.000Z`);
  const at = new Date(start);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return null;
  if (Number.isNaN(at.getTime()) || at.toISOString() !== start) return null;
  return { date, start, id };
}
