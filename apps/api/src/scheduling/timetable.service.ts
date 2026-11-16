import { Injectable } from '@nestjs/common';
import {
  type PutTimetableRequest,
  SCHEDULE_MAX_RANGE_DAYS,
  type SlotHolderMode,
  type SlotManagement,
  type TimetableCell,
  type TimetableQuery,
  type TimetableResponse,
  type TimetableSaveResponse,
  type TimetableSlot,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertReaches, protectedPersonSql, reaches } from '../workforce/scope-coverage.js';
import { mapScheduleDatabaseErrors, timeFromDb } from './scheduling.service.js';
import {
  type ScheduleAccess,
  scheduleAccess,
  scheduleVisibleSql,
  scheduleWorkingSql,
} from './scheduling-access.js';
import { uuid7 } from './uuid7.js';
import { daysBetween, DutyTimeError, type ResolvedDuty, resolveDuty } from './wall-time.js';

type Tx = Prisma.TransactionClient;

/** The longest a timetable save may run (its own work plus waiting for another save). */
const TIMETABLE_TRANSACTION_MS = 60_000;
type Reader = Tx | PrismaService;

const DUTY_PROBLEMS: Record<string, string> = {
  END_NOT_AFTER_START: 'the end must be after the start',
  LONGER_THAN_24_HOURS: 'a duty lasts at most 24 hours (S4)',
  OVERNIGHT_REQUIRED: 'a Salah slot ends after it starts on the same day',
  INVALID_INPUT: 'invalid date or time',
};

const validation = (path: string, message: string) =>
  new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });
/**
 * Owner decision D6: the one refusal for a change to a slot that has a holder outside the
 * caller's manageable scope. Deliberately names no cell, slot, holder, count or reason.
 */
export const TIMETABLE_SCOPE_CONFLICT =
  'One or more slots in this timetable cannot be changed with your access. Nothing was saved.';

/** The same refusal before any transaction (AccessRefusal is converted inside mutations only). */
const shapeError = (path: string, message: string) =>
  new AppException('VALIDATION_FAILED', {
    detail: 'The request body is invalid.',
    errors: [{ location: 'body', path, code: 'custom', message }],
  });

interface SlotRow {
  id: string;
  series_key: string;
  congregation_key: string;
  local_date: Date;
  local_start_time: Date;
  local_end_time: Date;
  start_at: Date;
  end_at: Date;
  work_location_id: string | null;
  holder_mode: SlotHolderMode;
  management: SlotManagement;
  status: 'DRAFT' | 'PUBLISHED' | 'CANCELLED';
  revision: number;
  published_revision: number | null;
  version: number;
}

interface HolderRow {
  id: string;
  slot_id: string;
  assignment_id: string;
  person_id: string;
  local_start_time: Date;
  local_end_time: Date;
  start_at: Date;
  end_at: Date;
  work_location_id: string | null;
}

interface AssignmentRow {
  id: string;
  person_id: string;
  program_id: string;
  position_id: string;
  start_date: Date;
  end_date: Date | null;
  status: 'ACTIVE' | 'CANCELLED';
  visible: boolean;
  working: boolean;
  /** Age-protected as of the organization's date (R-M3: such holders need an ORGANIZATION slot). */
  protected: boolean;
}

interface PlannedDuty {
  id: string;
  slotId: string;
  assignment: AssignmentRow;
  localDate: string;
  localStartTime: string;
  localEndTime: string;
  duty: ResolvedDuty;
  workLocationId: string | null;
  label: string;
  succeeds: string | null;
}

interface PlannedRetime {
  id: string;
  assignmentId: string;
  localStartTime: string;
  localEndTime: string;
  duty: ResolvedDuty;
  workLocationId: string | null;
}

const key = (date: string, series: string, congregation: string) =>
  `${date}|${series}|${congregation}`;

/**
 * Salah responsibility slots and the timetable (Phase 3, Batch 3.1B; ARCHITECTURE-CLARIFICATIONS
 * R13, decision S40 as revised in Revision 3; API-CONTRACTS §10.3).
 *
 * A slot is the program-level identity of a responsibility, keyed by (program, series,
 * congregation, date) (I8). Each responsible holder's duty is an ordinary shift occurrence that
 * references the slot; I9 keeps at most one live duty per assignment per slot, at most one in a
 * `SINGLE` slot, and every duty within its slot's program, date and interval.
 *
 * `PUT /schedules/series/timetable` upserts slots by key in ONE transaction, computes the holder
 * changes (add, reassign, remove, retime) and writes only the differences as draft revisions;
 * resubmitting the same payload writes nothing. A reassignment cancels the previous holder's
 * duty (`REASSIGNED`) and creates the successor's with `succeeds_occurrence_id`; the slot stays.
 *
 * Lock order (R10, Batch 3.1A): the shared access-control lock; a transaction-scoped lock per
 * program for timetable writers (only they take it, first, so it adds no cycle); the Persons of
 * every affected assignment `FOR UPDATE` (ascending); the assignments `FOR SHARE`; the existing
 * slots `FOR UPDATE` (ascending); their live duties `FOR UPDATE` (ascending). The deferred
 * database checks (I1, I6, I8, I9, revisions) are the backstop at commit.
 */
@Injectable()
export class TimetableService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  private static assertRange(from: string, to: string, location: 'body' | 'query'): void {
    if (daysBetween(from, to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        detail: `The request ${location} is invalid.`,
        errors: [
          {
            location,
            path: 'to',
            code: 'custom',
            message: `the range is at most ${SCHEDULE_MAX_RANGE_DAYS} days`,
          },
        ],
      });
    }
  }

  /** Working (manager) reach of a whole program: org, or the program itself, plus people. */
  private static managesProgram(acc: ScheduleAccess, programId: string): boolean {
    return (
      (acc.manage.org || acc.manage.programs.includes(programId)) && reaches(acc.workforceRead)
    );
  }

  private static readsProgram(acc: ScheduleAccess, programId: string): boolean {
    return acc.read.org || acc.read.programs.includes(programId);
  }

  private resolve(date: string, start: string, end: string, timeZone: string, path: string) {
    try {
      return resolveDuty(
        { localDate: date, localStartTime: start, localEndTime: end, endDayOffset: 0 },
        timeZone,
      );
    } catch (error) {
      if (error instanceof DutyTimeError) {
        throw validation(path, DUTY_PROBLEMS[error.problem] ?? 'invalid times');
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Read: GET /schedules/series/timetable
  // -------------------------------------------------------------------------

  async getTimetable(auth: AuthContext, q: TimetableQuery): Promise<TimetableResponse> {
    TimetableService.assertRange(q.from, q.to, 'query');
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const timeZone = await this.timeZone(this.prisma);
    const now = this.clock.now();
    const today = localDate(now, timeZone);
    const program = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM programs WHERE id = ${q.programId}::uuid`;
    if (program.length === 0) {
      throw new AppException('NOT_FOUND', { detail: 'No program with this ID.' });
    }
    // Slots confer no access (R13): the program itself must be in the caller's read scope.
    if (!TimetableService.readsProgram(acc, q.programId)) {
      throw new AppException('FORBIDDEN', {
        detail: 'You cannot view this program’s schedule.',
      });
    }
    const working = TimetableService.managesProgram(acc, q.programId);
    const series = q.seriesKeys ?? null;
    // Managers see the working copy; other readers see published revisions only (3.1A D6).
    const slots = await this.prisma.$queryRaw<
      (SlotRow & { end_day_offset: number; dst_flags: string[]; program_id: string })[]
    >`
      SELECT s.id, s.program_id, s.series_key, s.congregation_key, s.local_date,
             coalesce(r.local_start_time, s.local_start_time) AS local_start_time,
             coalesce(r.local_end_time, s.local_end_time) AS local_end_time,
             coalesce(r.start_at, s.start_at) AS start_at, coalesce(r.end_at, s.end_at) AS end_at,
             coalesce(r.dst_flags, s.dst_flags) AS dst_flags, s.end_day_offset,
             CASE WHEN ${working} THEN s.work_location_id ELSE r.work_location_id END AS work_location_id,
             coalesce(r.holder_mode, s.holder_mode)::text AS holder_mode,
             coalesce(r.management, s.management)::text AS management,
             coalesce(r.status, s.status)::text AS status,
             coalesce(r.revision, s.revision) AS revision, s.published_revision, s.version
      FROM responsibility_slots s
      LEFT JOIN responsibility_slot_revisions r
        ON NOT ${working} AND r.slot_id = s.id AND r.revision = s.published_revision
      WHERE s.program_id = ${q.programId}::uuid
        AND s.local_date BETWEEN ${q.from}::date AND ${q.to}::date
        AND (${series}::text[] IS NULL OR s.series_key = ANY(${series}::text[]))
        AND (CASE WHEN ${working} THEN s.status <> 'CANCELLED'
                  ELSE s.published_revision IS NOT NULL AND r.status <> 'CANCELLED' END)
      ORDER BY s.local_date, start_at, s.series_key, s.congregation_key, s.id`;
    const ids = slots.map((s) => s.id);
    const holders =
      ids.length === 0
        ? []
        : await this.prisma.$queryRaw<
            {
              id: string;
              slot_id: string;
              assignment_id: string;
              person_id: string;
              local_start_time: Date;
              local_end_time: Date;
              start_at: Date;
              end_at: Date;
              status: string;
              revision: number;
              published_revision: number | null;
              self_prepared: boolean;
              succeeds_occurrence_id: string | null;
              shown: boolean;
            }[]
          >`
            SELECT o.id, o.slot_id, o.assignment_id, o.person_id,
                   -- Published view (review M1): the published revision's values, never the
                   -- working copy (3.1A D6).
                   coalesce(pr.local_start_time, o.local_start_time) AS local_start_time,
                   coalesce(pr.local_end_time, o.local_end_time) AS local_end_time,
                   coalesce(pr.start_at, o.start_at) AS start_at,
                   coalesce(pr.end_at, o.end_at) AS end_at,
                   coalesce(pr.status, o.status)::text AS status,
                   coalesce(pr.revision, o.revision) AS revision, o.published_revision,
                   CASE WHEN ${working} THEN o.self_prepared ELSE false END AS self_prepared,
                   coalesce(pr.succeeds_occurrence_id, o.succeeds_occurrence_id) AS succeeds_occurrence_id,
                   (CASE WHEN ${working}
                         THEN ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')}
                         ELSE o.published_live
                              AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} END) AS shown
            FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
            LEFT JOIN shift_occurrence_revisions pr
              ON NOT ${working} AND pr.occurrence_id = o.id AND pr.revision = o.published_revision
            WHERE o.slot_id = ANY(${ids}::uuid[])
              AND (CASE WHEN ${working} THEN o.status <> 'CANCELLED' ELSE o.published_live END)
            ORDER BY o.start_at, o.id`;
    const bySlot = new Map<string, typeof holders>();
    for (const h of holders) bySlot.set(h.slot_id, [...(bySlot.get(h.slot_id) ?? []), h]);
    return {
      programId: q.programId,
      from: q.from,
      to: q.to,
      slots: slots.map((s): TimetableSlot => {
        const all = bySlot.get(s.id) ?? [];
        const shown = all.filter((h) => h.shown);
        const hidden = all.length - shown.length;
        return {
          slotId: s.id,
          programId: s.program_id,
          localDate: fromDbDate(s.local_date),
          seriesKey: s.series_key,
          congregationKey: s.congregation_key,
          localStartTime: timeFromDb(s.local_start_time),
          localEndTime: timeFromDb(s.local_end_time),
          startAt: s.start_at.toISOString(),
          endAt: s.end_at.toISOString(),
          dstFlags: s.dst_flags as TimetableSlot['dstFlags'],
          workLocationId: s.work_location_id,
          holderMode: s.holder_mode,
          management: s.management,
          status: s.status,
          revision: s.revision,
          publishedRevision: s.published_revision,
          pending: s.published_revision !== s.revision,
          version: s.version,
          // Readers below organization scope judge by the holders they may see (never a
          // hint about hidden holders, PERMISSIONS-AND-SCOPES R13). F3 requirement (2) (Owner
          // decision, Batch 3.1B; implemented in Batch 3.8): an organization-managed slot never
          // exposes `unstaffed` below organization scope (`null`, whatever its holders), so its
          // state cannot be linked to an age-protected holder leaving the reader's view.
          unstaffed: acc.read.org
            ? all.length === 0
            : s.management === 'ORGANIZATION'
              ? null
              : shown.length === 0,
          holders: shown.map((h) => ({
            occurrenceId: h.id,
            assignmentId: h.assignment_id,
            personId: h.person_id,
            localStartTime: timeFromDb(h.local_start_time),
            localEndTime: timeFromDb(h.local_end_time),
            startAt: h.start_at.toISOString(),
            endAt: h.end_at.toISOString(),
            status: h.status as TimetableSlot['holders'][number]['status'],
            revision: h.revision,
            publishedRevision: h.published_revision,
            pending: h.published_revision !== h.revision,
            selfPrepared: h.self_prepared,
            succeedsOccurrenceId: h.succeeds_occurrence_id,
          })),
          hiddenHolders: acc.read.org ? hidden : null,
          view: working ? 'working' : 'published',
        };
      }),
    };
  }

  // -------------------------------------------------------------------------
  // Write: PUT /schedules/series/timetable
  // -------------------------------------------------------------------------

  /** Request-shape rules that need no database (400 before any lock). */
  private static checkShape(input: PutTimetableRequest): void {
    TimetableService.assertRange(input.from, input.to, 'body');
    const seen = new Set<string>();
    input.cells.forEach((c, i) => {
      const at = `cells.${i}`;
      if (c.localDate < input.from || c.localDate > input.to) {
        throw shapeError(`${at}.localDate`, 'must lie within from and to');
      }
      const k = key(c.localDate, c.seriesKey, c.congregationKey);
      if (seen.has(k)) {
        throw shapeError(at, 'the same date, series and congregation appear twice');
      }
      seen.add(k);
      if (c.cancelled) {
        if (c.holders.length > 0) throw shapeError(`${at}.holders`, 'a cancelled cell has none');
        return;
      }
      if (!c.localStartTime) throw shapeError(`${at}.localStartTime`, 'is required');
      const assignments = new Set<string>();
      c.holders.forEach((h, j) => {
        if (assignments.has(h.assignmentId)) {
          throw shapeError(`${at}.holders.${j}.assignmentId`, 'appears twice in the cell');
        }
        assignments.add(h.assignmentId);
      });
    });
  }

  async putTimetable(
    auth: AuthContext,
    input: PutTimetableRequest,
  ): Promise<TimetableSaveResponse> {
    TimetableService.checkShape(input);
    return mapScheduleDatabaseErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const acc = await scheduleAccess(tx, auth, grants);
          assertReaches(acc.manage, 'schedules.manage', 'transaction');
          return this.save(tx, auth, acc, input);
        },
        // A 1,000-cell save, or one waiting for another save of the program, outlasts Prisma's
        // 5 s default (review M2); a timeout is answered 409 (retry), never 500.
        { lock: 'shared', transaction: { maxWait: 10_000, timeout: TIMETABLE_TRANSACTION_MS } },
      ),
    );
  }

  private async save(
    tx: Tx,
    auth: AuthContext,
    acc: ScheduleAccess,
    input: PutTimetableRequest,
  ): Promise<TimetableSaveResponse> {
    const timeZone = await this.timeZone(tx);
    const now = this.clock.now();
    const today = localDate(now, timeZone);
    const programId = input.programId;
    const program = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM programs WHERE id = ${programId}::uuid FOR SHARE`;
    if (!program[0]) throw new AccessRefusal('NOT_FOUND', 'No program with this ID.');
    if (!TimetableService.managesProgram(acc, programId)) {
      throw new AccessRefusal('FORBIDDEN', 'You cannot manage this program’s schedule.', {
        action: 'access.denied',
        subject: { type: 'program', id: programId },
        details: { required: ['schedules.manage', 'workforce.read'], where: 'timetable:program' },
      });
    }
    if (program[0].status !== 'ACTIVE') {
      throw new AccessRefusal('CONFLICT', 'An inactive program cannot be scheduled.');
    }
    // Timetable writers of one program are serialized (taken before any row lock; no other path
    // takes it): concurrent identical saves then see each other's slots and write nothing.
    await tx.$queryRaw`
      SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`timetable:${programId}`}, 0))`;

    const cells = input.cells;
    const loadSlots = () =>
      cells.length === 0
        ? Promise.resolve([] as SlotRow[])
        : tx.$queryRaw<SlotRow[]>`
            SELECT s.id, s.series_key, s.congregation_key, s.local_date, s.local_start_time,
                   s.local_end_time, s.start_at, s.end_at, s.work_location_id,
                   s.holder_mode::text AS holder_mode, s.management::text AS management,
                   s.status::text AS status, s.revision,
                   s.published_revision, s.version
            FROM responsibility_slots s
            JOIN unnest(${cells.map((c) => c.localDate)}::date[],
                        ${cells.map((c) => c.seriesKey)}::text[],
                        ${cells.map((c) => c.congregationKey)}::text[]) AS k(d, se, co)
              ON s.local_date = k.d AND s.series_key = k.se AND s.congregation_key = k.co
            WHERE s.program_id = ${programId}::uuid AND s.status <> 'CANCELLED'
            ORDER BY s.id`;
    const loadHolders = (slotIds: string[]) =>
      slotIds.length === 0
        ? Promise.resolve([] as HolderRow[])
        : tx.$queryRaw<HolderRow[]>`
            SELECT o.id, o.slot_id, o.assignment_id, o.person_id, o.local_start_time,
                   o.local_end_time, o.start_at, o.end_at, o.work_location_id
            FROM shift_occurrences o
            WHERE o.slot_id = ANY(${slotIds}::uuid[]) AND o.status <> 'CANCELLED'
            ORDER BY o.id`;

    // 1. Who is involved: the requested holders and the current holders of the cells' slots.
    const firstSlots = await loadSlots();
    const firstHolders = await loadHolders(firstSlots.map((s) => s.id));
    const assignmentIds = [
      ...new Set([
        ...cells.flatMap((c) => c.holders.map((h) => h.assignmentId)),
        ...firstHolders.map((h) => h.assignment_id),
      ]),
    ].sort();
    // 2. Locks in the approved order: Persons, assignments, slots, duties.
    // Review L1: only Persons whose assignment is in this program and reachable by the caller
    // are locked; any other id is refused below without having locked anyone.
    if (assignmentIds.length > 0) {
      await tx.$queryRaw`
        SELECT id FROM persons
        WHERE id IN (SELECT a.person_id FROM assignments a
                     WHERE a.id = ANY(${assignmentIds}::uuid[]) AND a.program_id = ${programId}::uuid
                       AND (${scheduleVisibleSql(acc, 'a', today)} OR ${scheduleWorkingSql(acc, 'a', today)}))
        ORDER BY id FOR UPDATE`;
    }
    const assignmentRows =
      assignmentIds.length === 0
        ? []
        : await tx.$queryRaw<AssignmentRow[]>`
            SELECT a.id, a.person_id, a.program_id, a.position_id, a.start_date, a.end_date,
                   a.status::text AS status,
                   ${scheduleVisibleSql(acc, 'a', today)} AS visible,
                   ${scheduleWorkingSql(acc, 'a', today)} AS working,
                   ${protectedPersonSql(Prisma.raw('a.person_id'), today)} AS protected
            FROM assignments a WHERE a.id = ANY(${assignmentIds}::uuid[])
            ORDER BY a.id`;
    // Then the reachable in-program assignments FOR SHARE (their Persons are locked above).
    if (assignmentIds.length > 0) {
      await tx.$queryRaw`
        SELECT a.id FROM assignments a
        WHERE a.id = ANY(${assignmentIds}::uuid[]) AND a.program_id = ${programId}::uuid
          AND (${scheduleVisibleSql(acc, 'a', today)} OR ${scheduleWorkingSql(acc, 'a', today)})
        ORDER BY a.id FOR SHARE`;
    }
    const assignments = new Map(assignmentRows.map((a) => [a.id, a]));
    const slots = await tx.$queryRaw<SlotRow[]>`
      SELECT id FROM responsibility_slots WHERE id = ANY(${firstSlots.map((s) => s.id)}::uuid[])
      ORDER BY id FOR UPDATE`.then(() => loadSlots());
    const holderRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM shift_occurrences
      WHERE slot_id = ANY(${slots.map((s) => s.id)}::uuid[]) AND status <> 'CANCELLED'
      ORDER BY id FOR UPDATE`.then(() => loadHolders(slots.map((s) => s.id)));
    const slotByKey = new Map(
      slots.map((s) => [key(fromDbDate(s.local_date), s.series_key, s.congregation_key), s]),
    );
    const holdersBySlot = new Map<string, HolderRow[]>();
    for (const h of holderRows) {
      holdersBySlot.set(h.slot_id, [...(holdersBySlot.get(h.slot_id) ?? []), h]);
    }
    const actor = await tx.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    const actorPerson = actor[0]?.person_id ?? null;
    // R-M3 (owner decision, option 2): organization-managed slots are changed only with
    // organization-scope working authority; the classification never depends on the holders.
    const organizationManager = acc.manage.org && acc.workforceRead.org;
    const refuseOrganizationManaged = (slotId: string | null, index: number) => {
      throw new AccessRefusal(
        'FORBIDDEN',
        'This slot is organization-managed: only an organization-wide schedule manager can change or classify it.',
        {
          action: 'access.denied',
          subject: slotId
            ? { type: 'responsibility_slot', id: slotId }
            : { type: 'program', id: programId },
          details: {
            required: ['schedules.manage', 'workforce.read'],
            where: 'timetable:organization_managed',
            cell: index,
          },
        },
      );
    };

    // 3. Plan every cell.
    const newSlots: {
      id: string;
      cell: TimetableCell;
      duty: ResolvedDuty;
      end: string;
      workLocationId: string | null;
      mode: SlotHolderMode;
      management: SlotManagement;
    }[] = [];
    const revisedSlots: {
      id: string;
      start: string;
      end: string;
      duty: ResolvedDuty;
      workLocationId: string | null;
      mode: SlotHolderMode;
      management: SlotManagement;
    }[] = [];
    const cancelledSlots: string[] = [];
    const cancels: { id: string; reason: 'REASSIGNED' | 'CANCELLED' }[] = [];
    const retimes: PlannedRetime[] = [];
    const creates: PlannedDuty[] = [];
    const locationChecks: { workLocationId: string; date: string; path: string }[] = [];
    const diffs: TimetableSaveResponse['cells'] = [];
    /** Cells that would change a slot with a holder outside the caller's scope (D6). */
    const refusedSlots: { slotId: string; cell: number }[] = [];
    /** Each changed slot's management after the save, and before it (audit, review L-8). */
    const managementOf = new Map<string, SlotManagement>();
    const managementBefore = new Map<string, SlotManagement>();
    const summary = {
      slotsCreated: 0,
      slotsChanged: 0,
      slotsCancelled: 0,
      holdersAdded: 0,
      holdersReassigned: 0,
      holdersRemoved: 0,
      holdersRetimed: 0,
      unchanged: 0,
    };

    const holderAssignment = (assignmentId: string, path: string, date: string) => {
      const a = assignments.get(assignmentId);
      if (!a || (!a.visible && !a.working)) {
        throw new AccessRefusal('NOT_FOUND', 'No assignment with this ID.');
      }
      if (!a.working) {
        throw new AccessRefusal('FORBIDDEN', 'You can view this schedule but not change it.', {
          action: 'access.denied',
          subject: { type: 'assignment', id: assignmentId },
          details: { required: ['schedules.manage', 'workforce.read'], where: 'timetable:holder' },
        });
      }
      if (a.program_id !== programId) {
        throw validation(path, 'the assignment belongs to another program');
      }
      if (a.status !== 'ACTIVE') throw validation(path, 'the assignment is cancelled');
      const start = fromDbDate(a.start_date);
      const end = a.end_date ? fromDbDate(a.end_date) : null;
      if (date < start || (end !== null && date > end)) {
        throw validation(path, 'the slot’s date must lie within the assignment’s dates');
      }
      return a;
    };

    cells.forEach((cell, index) => {
      const at = `cells.${index}`;
      const k = key(cell.localDate, cell.seriesKey, cell.congregationKey);
      const slot = slotByKey.get(k) ?? null;
      const current = slot ? (holdersBySlot.get(slot.id) ?? []) : [];
      const diff: TimetableSaveResponse['cells'][number] = {
        localDate: cell.localDate,
        seriesKey: cell.seriesKey,
        congregationKey: cell.congregationKey,
        slotId: slot?.id ?? null,
        outcome: 'UNCHANGED',
        slotChanged: false,
        added: [],
        removed: [],
        reassigned: [],
        retimed: [],
      };
      // Owner decision D6: a slot with a live holder outside the caller's manageable scope
      // (in practice a protected Person the caller may not see: B13-4 gives every program
      // manager workforce.read over the program's other Persons) is never changed,
      // neither wholly nor partly. Any change to it is refused with one generic 409 that names
      // no cell, slot, holder, count or reason, after all other checks; nothing is written. The caller's
      // view of the slot is the holders they can see, so resubmitting that view is UNCHANGED.
      const outsideScope = current.some((h) => !assignments.get(h.assignment_id)?.working);
      const seen = current.filter((h) => {
        const a = assignments.get(h.assignment_id);
        return a?.visible === true || a?.working === true;
      });
      const refuseOutsideScope = (slotId: string) => {
        // Recorded, not thrown here: the refusal comes only after every other check (review
        // R-M3), so it cannot be told apart from a valid save by a request that is invalid in
        // some other way; a probe must be a real change, which is written and audited.
        if (outsideScope) refusedSlots.push({ slotId, cell: index });
      };
      const started = (instant: Date) => instant <= now;

      if (cell.cancelled) {
        if (!slot) {
          diff.outcome = 'ABSENT';
          summary.unchanged++;
          diffs.push(diff);
          return;
        }
        if (started(slot.start_at)) {
          throw new AccessRefusal(
            'OCCURRENCE_STARTED',
            `The ${cell.seriesKey} slot on ${cell.localDate} has already started; it is not changed by the timetable.`,
          );
        }
        if (slot.management === 'ORGANIZATION' && !organizationManager) {
          refuseOrganizationManaged(slot.id, index);
        }
        refuseOutsideScope(slot.id);
        cancelledSlots.push(slot.id);
        managementOf.set(slot.id, slot.management);
        managementBefore.set(slot.id, slot.management);
        for (const h of current) {
          cancels.push({ id: h.id, reason: 'CANCELLED' });
          diff.removed.push({ assignmentId: h.assignment_id, occurrenceId: h.id });
        }
        diff.outcome = 'CANCELLED';
        diff.slotChanged = true;
        summary.slotsCancelled++;
        summary.holdersRemoved += current.length;
        diffs.push(diff);
        return;
      }

      const startTime = cell.localStartTime as string;
      const endTime = cell.localEndTime ?? (slot ? timeFromDb(slot.local_end_time) : undefined);
      if (!endTime) throw validation(`${at}.localEndTime`, 'is required for a new slot');
      const mode: SlotHolderMode = cell.holderMode ?? slot?.holder_mode ?? 'SINGLE';
      const management: SlotManagement = cell.management ?? slot?.management ?? 'PROGRAM';
      const workLocationId =
        cell.workLocationId !== undefined ? cell.workLocationId : (slot?.work_location_id ?? null);
      const slotDuty = this.resolve(cell.localDate, startTime, endTime, timeZone, at);
      if (mode === 'SINGLE' && cell.holders.length > 1) {
        throw new AccessRefusal(
          'SLOT_HOLDER_LIMIT',
          `The ${cell.seriesKey} slot on ${cell.localDate} is SINGLE: give one holder, or make it JOINT.`,
        );
      }
      // Desired holders and their intervals (the slot's, or a declared JOINT sub-interval).
      const desired = cell.holders.map((h, j) => {
        const path = `${at}.holders.${j}`;
        const a = holderAssignment(h.assignmentId, `${path}.assignmentId`, cell.localDate);
        let interval = { start: startTime, end: endTime, duty: slotDuty };
        if (h.localStartTime && h.localEndTime) {
          if (mode !== 'JOINT') {
            throw validation(`${path}.localStartTime`, 'sub-intervals are for JOINT slots only');
          }
          const sub = this.resolve(
            cell.localDate,
            h.localStartTime,
            h.localEndTime,
            timeZone,
            path,
          );
          if (sub.startAt < slotDuty.startAt || sub.endAt > slotDuty.endAt) {
            throw new AccessRefusal(
              'SUB_INTERVAL_OUTSIDE_SLOT',
              `A holder's sub-interval must lie within the ${cell.seriesKey} slot (${startTime}–${endTime}).`,
            );
          }
          interval = { start: h.localStartTime, end: h.localEndTime, duty: sub };
        }
        return { a, interval };
      });

      const slotChanged =
        slot !== null &&
        (slot.start_at.getTime() !== slotDuty.startAt.getTime() ||
          slot.end_at.getTime() !== slotDuty.endAt.getTime() ||
          timeFromDb(slot.local_start_time) !== startTime ||
          timeFromDb(slot.local_end_time) !== endTime ||
          slot.work_location_id !== workLocationId ||
          slot.holder_mode !== mode ||
          slot.management !== management);
      const currentBy = new Map(seen.map((h) => [h.assignment_id, h]));
      const desiredIds = new Set(desired.map((d) => d.a.id));
      const removed = seen.filter((h) => !desiredIds.has(h.assignment_id));
      const added = desired.filter((d) => !currentBy.has(d.a.id));
      const kept = desired.filter((d) => currentBy.has(d.a.id));
      const retimed = kept.filter((d) => {
        const h = currentBy.get(d.a.id) as HolderRow;
        return (
          h.start_at.getTime() !== d.interval.duty.startAt.getTime() ||
          h.end_at.getTime() !== d.interval.duty.endAt.getTime() ||
          timeFromDb(h.local_start_time) !== d.interval.start ||
          timeFromDb(h.local_end_time) !== d.interval.end ||
          h.work_location_id !== workLocationId
        );
      });
      const changes =
        slot === null || slotChanged || removed.length + added.length + retimed.length > 0;
      if (!changes) {
        summary.unchanged++;
        diffs.push(diff);
        return;
      }
      if ((slot && started(slot.start_at)) || started(slotDuty.startAt)) {
        throw new AccessRefusal(
          'OCCURRENCE_STARTED',
          `The ${cell.seriesKey} slot on ${cell.localDate} has already started; it is not changed by the timetable.`,
        );
      }
      if (
        !organizationManager &&
        (management === 'ORGANIZATION' || slot?.management === 'ORGANIZATION')
      ) {
        refuseOrganizationManaged(slot?.id ?? null, index);
      }
      // R-M3: an age-protected Person may hold only an organization-managed slot. Only holders
      // the caller can see are named here (a hidden one is a D6 refusal below).
      if (management === 'PROGRAM') {
        desired.forEach((d, j) => {
          if (d.a.protected) {
            throw validation(
              `${at}.holders.${j}.assignmentId`,
              'an age-protected Person may hold only an organization-managed slot',
            );
          }
        });
      }
      if (slot) refuseOutsideScope(slot.id);
      if (workLocationId !== null) {
        locationChecks.push({ workLocationId, date: cell.localDate, path: `${at}.workLocationId` });
      }
      let slotId: string;
      if (!slot) {
        slotId = uuid7();
        newSlots.push({
          id: slotId,
          cell,
          duty: slotDuty,
          end: endTime,
          workLocationId,
          mode,
          management,
        });
        diff.outcome = 'CREATED';
        diff.slotChanged = true;
        summary.slotsCreated++;
      } else {
        slotId = slot.id;
        if (slotChanged) {
          revisedSlots.push({
            id: slot.id,
            start: startTime,
            end: endTime,
            duty: slotDuty,
            workLocationId,
            mode,
            management,
          });
          diff.slotChanged = true;
          summary.slotsChanged++;
        }
        diff.outcome = 'CHANGED';
      }
      diff.slotId = slotId;
      managementOf.set(slotId, management);
      if (slot) managementBefore.set(slotId, slot.management);
      const label = (
        cell.congregationKey === 'main'
          ? cell.seriesKey
          : `${cell.seriesKey} · ${cell.congregationKey}`
      ).slice(0, 100);
      // Reassignments pair removed and added holders (R13.3): the predecessor is cancelled
      // (REASSIGNED) and the successor references it. Extra removals are cancellations; extra
      // additions are new holders.
      const pairs = Math.min(removed.length, added.length);
      removed.forEach((h, i) => {
        cancels.push({ id: h.id, reason: i < pairs ? 'REASSIGNED' : 'CANCELLED' });
        if (i >= pairs) {
          diff.removed.push({ assignmentId: h.assignment_id, occurrenceId: h.id });
          summary.holdersRemoved++;
        }
      });
      added.forEach((d, i) => {
        const predecessor = i < pairs ? (removed[i] as HolderRow) : null;
        const id = uuid7();
        creates.push({
          id,
          slotId,
          assignment: d.a,
          localDate: cell.localDate,
          localStartTime: d.interval.start,
          localEndTime: d.interval.end,
          duty: d.interval.duty,
          workLocationId,
          label,
          succeeds: predecessor?.id ?? null,
        });
        if (predecessor) {
          diff.reassigned.push({
            fromAssignmentId: predecessor.assignment_id,
            fromOccurrenceId: predecessor.id,
            toAssignmentId: d.a.id,
            toOccurrenceId: id,
          });
          summary.holdersReassigned++;
        } else {
          diff.added.push({ assignmentId: d.a.id, occurrenceId: id });
          summary.holdersAdded++;
        }
      });
      for (const d of retimed) {
        const h = currentBy.get(d.a.id) as HolderRow;
        retimes.push({
          id: h.id,
          assignmentId: d.a.id,
          localStartTime: d.interval.start,
          localEndTime: d.interval.end,
          duty: d.interval.duty,
          workLocationId,
        });
        diff.retimed.push({ assignmentId: d.a.id, occurrenceId: h.id });
        summary.holdersRetimed++;
      }
      diffs.push(diff);
    });

    // 4. Checks that need the database: locations (I4), overlaps (I1).
    await this.checkLocations(tx, programId, locationChecks);
    await this.checkOverlaps(
      tx,
      [
        ...creates.map((c) => ({
          assignmentId: c.assignment.id,
          startAt: c.duty.startAt,
          endAt: c.duty.endAt,
          localDate: c.localDate,
        })),
        ...retimes.map((r) => ({
          assignmentId: r.assignmentId,
          startAt: r.duty.startAt,
          endAt: r.duty.endAt,
          localDate: r.duty.localDate,
        })),
      ],
      [...cancels.map((c) => c.id), ...retimes.map((r) => r.id)],
    );

    // Owner decision D6: after every other check and before any write, one generic refusal
    // (no cell, slot, holder, count or reason in the response; details for auditors only).
    if (refusedSlots.length > 0) {
      throw new AccessRefusal('CONFLICT', TIMETABLE_SCOPE_CONFLICT, {
        action: 'access.denied',
        subject: {
          type: 'responsibility_slot',
          id: (refusedSlots[0] as { slotId: string }).slotId,
        },
        details: {
          required: ['schedules.manage', 'workforce.read'],
          where: 'timetable:holder_outside_scope',
          slots: refusedSlots,
        },
      });
    }

    // 5. Writes, only the differences (deferred checks run at commit).
    const note = redactFreeText(input.reason).slice(0, 500);
    const correlationId = getRequestContext()?.correlationId ?? null;
    const actorId = auth.user.id;
    await this.insertSlots(tx, programId, newSlots, note, actorId, correlationId);
    await this.reviseSlots(tx, revisedSlots, cancelledSlots, note, actorId, correlationId);
    await this.cancelDuties(tx, cancels, actorPerson, note, actorId, correlationId);
    await this.retimeDuties(tx, retimes, actorPerson, note, actorId, correlationId);
    await this.insertDuties(tx, creates, actorPerson, note, actorId, correlationId);

    // 6. Audit: one event per changed slot (every changed duty by id) and a summary.
    for (const d of diffs) {
      if (d.outcome === 'UNCHANGED' || d.outcome === 'ABSENT' || !d.slotId) continue;
      await this.audit.record(
        {
          action:
            d.outcome === 'CREATED'
              ? 'schedule.slot.created'
              : d.outcome === 'CANCELLED'
                ? 'schedule.slot.cancelled'
                : 'schedule.slot.changed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: actorId },
          subject: { type: 'responsibility_slot', id: d.slotId },
          reason: input.reason,
          details: {
            programId,
            seriesKey: d.seriesKey,
            congregationKey: d.congregationKey,
            localDate: d.localDate,
            slotChanged: d.slotChanged,
            management: managementOf.get(d.slotId),
            managementBefore: managementBefore.get(d.slotId) ?? null,
            // Owner decision D12: every duty the save created, cancelled or revised is named
            // here with its assignment (ids only), so each duty revision written by this save
            // (same correlation id) is traceable to exactly one slot event.
            added: d.added,
            removed: d.removed,
            reassigned: d.reassigned,
            retimed: d.retimed,
          },
        },
        tx,
      );
    }
    if (diffs.some((d) => d.outcome !== 'UNCHANGED' && d.outcome !== 'ABSENT')) {
      await this.audit.record(
        {
          action: 'schedule.timetable.saved',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: actorId },
          subject: { type: 'program', id: programId },
          reason: input.reason,
          details: { from: input.from, to: input.to, cells: cells.length, ...summary },
        },
        tx,
      );
    }
    return { programId, summary, cells: diffs };
  }

  private async checkLocations(
    tx: Tx,
    programId: string,
    checks: { workLocationId: string; date: string; path: string }[],
  ): Promise<void> {
    if (checks.length === 0) return;
    const locations = [...new Set(checks.map((c) => c.workLocationId))].sort();
    // Review S-1 (3.1A): lock the locations and their links so a concurrent change waits.
    await tx.$queryRaw`
      SELECT id FROM work_locations WHERE id = ANY(${locations}::uuid[]) ORDER BY id FOR SHARE`;
    await tx.$queryRaw`
      SELECT id FROM program_work_locations
      WHERE work_location_id = ANY(${locations}::uuid[]) AND program_id = ${programId}::uuid
      ORDER BY id FOR SHARE`;
    const bad = await tx.$queryRaw<{ i: number }[]>`
      SELECT c.i FROM unnest(${checks.map((c) => c.workLocationId)}::uuid[],
                             ${checks.map((c) => c.date)}::date[]) WITH ORDINALITY AS c(loc, d, i)
      WHERE NOT EXISTS (
        SELECT 1 FROM work_locations w JOIN program_work_locations l ON l.work_location_id = w.id
        WHERE w.id = c.loc AND w.status = 'ACTIVE' AND l.program_id = ${programId}::uuid
          AND l.start_date <= c.d AND (l.end_date IS NULL OR l.end_date >= c.d))
      ORDER BY c.i LIMIT 1`;
    const first = bad[0];
    if (first) {
      const check = checks[Number(first.i) - 1];
      throw validation(
        check?.path ?? 'workLocationId',
        'must be an active work location of the program on this date',
      );
    }
  }

  /** I1 at the service level: the new intervals must not overlap each other or live duties. */
  private async checkOverlaps(
    tx: Tx,
    intervals: { assignmentId: string; startAt: Date; endAt: Date; localDate: string }[],
    excluding: string[],
  ): Promise<void> {
    if (intervals.length === 0) return;
    const sorted = [...intervals].sort(
      (a, b) =>
        a.assignmentId.localeCompare(b.assignmentId) || a.startAt.getTime() - b.startAt.getTime(),
    );
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (prev && cur && prev.assignmentId === cur.assignmentId && cur.startAt < prev.endAt) {
        throw new AccessRefusal(
          'CONFLICT',
          `One assignment would hold two overlapping duties (${prev.localDate} and ${cur.localDate}).`,
        );
      }
    }
    const rows = await tx.$queryRaw<{ id: string; local_date: Date }[]>`
      SELECT DISTINCT o.id, o.local_date FROM shift_occurrences o
      JOIN unnest(${intervals.map((i) => i.assignmentId)}::uuid[],
                  ${intervals.map((i) => i.startAt)}::timestamptz[],
                  ${intervals.map((i) => i.endAt)}::timestamptz[]) AS n(a, s, e)
        ON o.assignment_id = n.a
       AND tstzrange(o.start_at, o.end_at, '[)') && tstzrange(n.s, n.e, '[)')
      WHERE o.status <> 'CANCELLED' AND NOT (o.id = ANY(${excluding}::uuid[]))
      ORDER BY o.local_date, o.id LIMIT 20`;
    if (rows.length > 0) {
      throw new AccessRefusal(
        'CONFLICT',
        'A holder would overlap another duty of the same assignment.',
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

  // -------------------------------------------------------------------------
  // Set-based writers. Every change writes the next revision snapshot (the deferred revision
  // checks verify it at commit).
  // -------------------------------------------------------------------------

  private async insertSlots(
    tx: Tx,
    programId: string,
    slots: {
      id: string;
      cell: TimetableCell;
      duty: ResolvedDuty;
      end: string;
      workLocationId: string | null;
      mode: SlotHolderMode;
      management: SlotManagement;
    }[],
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (slots.length === 0) return;
    await tx.$executeRaw`
      WITH input AS (
        SELECT * FROM unnest(
          ${slots.map((s) => s.id)}::uuid[],
          ${slots.map((s) => s.cell.seriesKey)}::text[],
          ${slots.map((s) => s.cell.congregationKey)}::text[],
          ${slots.map((s) => s.cell.localDate)}::date[],
          ${slots.map((s) => s.cell.localStartTime as string)}::time[],
          ${slots.map((s) => s.end)}::time[],
          ${slots.map((s) => s.duty.startAt)}::timestamptz[],
          ${slots.map((s) => s.duty.endAt)}::timestamptz[],
          ${slots.map((s) => s.duty.dstFlags.join(','))}::text[],
          ${slots.map((s) => s.workLocationId)}::uuid[],
          ${slots.map((s) => s.mode)}::text[],
          ${slots.map((s) => s.management)}::text[]
        ) AS i(id, series_key, congregation_key, local_date, local_start_time, local_end_time,
               start_at, end_at, dst_flags, work_location_id, holder_mode, management)
      ), inserted AS (
        INSERT INTO responsibility_slots (id, program_id, series_key, congregation_key, local_date,
          local_start_time, local_end_time, start_at, end_at, dst_flags, work_location_id,
          holder_mode, management, created_by_id, updated_by_id, updated_at)
        SELECT i.id, ${programId}::uuid, i.series_key, i.congregation_key, i.local_date,
               i.local_start_time, i.local_end_time, i.start_at, i.end_at,
               coalesce(string_to_array(nullif(i.dst_flags, ''), ','), ARRAY[]::text[]),
               i.work_location_id, i.holder_mode::slot_holder_mode,
               i.management::slot_management, ${actor}::uuid, ${actor}::uuid,
               CURRENT_TIMESTAMP
        FROM input i
        RETURNING *
      )
      INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
        congregation_key, local_date, local_start_time, local_end_time, end_day_offset, start_at,
        end_at, dst_flags, work_location_id, holder_mode, management, status, change_reason,
        reason_note, actor_user_id, correlation_id)
      SELECT s.id, s.revision, s.program_id, s.series_key, s.congregation_key, s.local_date,
             s.local_start_time, s.local_end_time, s.end_day_offset, s.start_at, s.end_at,
             s.dst_flags, s.work_location_id, s.holder_mode, s.management, s.status, 'CREATED',
             ${note},
             ${actor}::uuid, ${correlationId}
      FROM inserted s`;
  }

  private async reviseSlots(
    tx: Tx,
    revised: {
      id: string;
      start: string;
      end: string;
      duty: ResolvedDuty;
      workLocationId: string | null;
      mode: SlotHolderMode;
      management: SlotManagement;
    }[],
    cancelled: string[],
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (revised.length > 0) {
      await tx.$executeRaw`
        UPDATE responsibility_slots s SET
          local_start_time = u.st, local_end_time = u.et, start_at = u.sa, end_at = u.ea,
          dst_flags = coalesce(string_to_array(nullif(u.flags, ''), ','), ARRAY[]::text[]),
          work_location_id = u.loc, holder_mode = u.mode::slot_holder_mode,
          management = u.mgmt::slot_management,
          revision = s.revision + 1, version = s.version + 1,
          updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        FROM unnest(${revised.map((r) => r.id)}::uuid[], ${revised.map((r) => r.start)}::time[],
                    ${revised.map((r) => r.end)}::time[],
                    ${revised.map((r) => r.duty.startAt)}::timestamptz[],
                    ${revised.map((r) => r.duty.endAt)}::timestamptz[],
                    ${revised.map((r) => r.duty.dstFlags.join(','))}::text[],
                    ${revised.map((r) => r.workLocationId)}::uuid[],
                    ${revised.map((r) => r.mode)}::text[],
                    ${revised.map((r) => r.management)}::text[])
          AS u(id, st, et, sa, ea, flags, loc, mode, mgmt)
        WHERE s.id = u.id`;
    }
    if (cancelled.length > 0) {
      await tx.$executeRaw`
        UPDATE responsibility_slots SET status = 'CANCELLED', revision = revision + 1,
          version = version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        WHERE id = ANY(${cancelled}::uuid[])`;
    }
    const ids = [...revised.map((r) => r.id), ...cancelled];
    if (ids.length === 0) return;
    const reasons = [...revised.map(() => 'EDITED'), ...cancelled.map(() => 'CANCELLED')];
    await tx.$executeRaw`
      INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
        congregation_key, local_date, local_start_time, local_end_time, end_day_offset, start_at,
        end_at, dst_flags, work_location_id, holder_mode, management, status, change_reason,
        reason_note, actor_user_id, correlation_id)
      SELECT s.id, s.revision, s.program_id, s.series_key, s.congregation_key, s.local_date,
             s.local_start_time, s.local_end_time, s.end_day_offset, s.start_at, s.end_at,
             s.dst_flags, s.work_location_id, s.holder_mode, s.management, s.status,
             u.reason::schedule_change_reason, ${note}, ${actor}::uuid, ${correlationId}
      FROM responsibility_slots s
      JOIN unnest(${ids}::uuid[], ${reasons}::text[]) AS u(id, reason) ON u.id = s.id`;
  }

  /** Revision snapshots of the given duties at their current revision. */
  private async snapshotDuties(
    tx: Tx,
    rows: { id: string; reason: string; category: string | null }[],
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (rows.length === 0) return;
    await tx.$executeRaw`
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, work_location_id, template_id, slot_id, succeeds_occurrence_id,
        origin, local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
        dst_flags, label, detached, status, self_prepared, change_reason, cancellation_category,
        reason_note, actor_user_id, correlation_id)
      SELECT o.id, o.revision, o.assignment_id, o.person_id, o.program_id, o.position_id,
             o.work_location_id, o.template_id, o.slot_id, o.succeeds_occurrence_id, o.origin,
             o.local_date, o.local_start_time, o.local_end_time, o.end_day_offset, o.start_at,
             o.end_at, o.dst_flags, o.label, o.detached, o.status, o.self_prepared,
             u.reason::schedule_change_reason, u.category::schedule_cancellation_category,
             ${note}, ${actor}::uuid, ${correlationId}
      FROM shift_occurrences o
      JOIN unnest(${rows.map((r) => r.id)}::uuid[], ${rows.map((r) => r.reason)}::text[],
                  ${rows.map((r) => r.category)}::text[]) AS u(id, reason, category)
        ON u.id = o.id`;
  }

  private async cancelDuties(
    tx: Tx,
    cancels: { id: string; reason: 'REASSIGNED' | 'CANCELLED' }[],
    actorPerson: string | null,
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (cancels.length === 0) return;
    await tx.$executeRaw`
      UPDATE shift_occurrences SET status = 'CANCELLED', revision = revision + 1,
        version = version + 1, self_prepared = (person_id = ${actorPerson}::uuid) IS TRUE,
        updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
      WHERE id = ANY(${cancels.map((c) => c.id)}::uuid[])`;
    // A removal is a timetable schedule change (D2 category); a reassignment carries none.
    await this.snapshotDuties(
      tx,
      cancels.map((c) => ({
        id: c.id,
        reason: c.reason,
        category: c.reason === 'CANCELLED' ? 'SCHEDULE_CHANGE' : null,
      })),
      note,
      actor,
      correlationId,
    );
  }

  private async retimeDuties(
    tx: Tx,
    retimes: PlannedRetime[],
    actorPerson: string | null,
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (retimes.length === 0) return;
    await tx.$executeRaw`
      UPDATE shift_occurrences o SET
        local_start_time = u.st, local_end_time = u.et, start_at = u.sa, end_at = u.ea,
        dst_flags = coalesce(string_to_array(nullif(u.flags, ''), ','), ARRAY[]::text[]),
        work_location_id = u.loc, revision = o.revision + 1, version = o.version + 1,
        self_prepared = (o.person_id = ${actorPerson}::uuid) IS TRUE,
        updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
      FROM unnest(${retimes.map((r) => r.id)}::uuid[],
                  ${retimes.map((r) => r.localStartTime)}::time[],
                  ${retimes.map((r) => r.localEndTime)}::time[],
                  ${retimes.map((r) => r.duty.startAt)}::timestamptz[],
                  ${retimes.map((r) => r.duty.endAt)}::timestamptz[],
                  ${retimes.map((r) => r.duty.dstFlags.join(','))}::text[],
                  ${retimes.map((r) => r.workLocationId)}::uuid[]) AS u(id, st, et, sa, ea, flags, loc)
      WHERE o.id = u.id`;
    await this.snapshotDuties(
      tx,
      retimes.map((r) => ({ id: r.id, reason: 'EDITED', category: null })),
      note,
      actor,
      correlationId,
    );
  }

  private async insertDuties(
    tx: Tx,
    creates: PlannedDuty[],
    actorPerson: string | null,
    note: string,
    actor: string,
    correlationId: string | null,
  ): Promise<void> {
    if (creates.length === 0) return;
    await tx.$executeRaw`
      INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
        work_location_id, slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
        local_end_time, start_at, end_at, dst_flags, label, self_prepared, created_by_id,
        updated_by_id, updated_at)
      SELECT i.id, i.a, i.p, i.prog, i.pos, i.loc, i.slot, i.succ, 'ONE_OFF', i.d, i.st, i.et,
             i.sa, i.ea, coalesce(string_to_array(nullif(i.flags, ''), ','), ARRAY[]::text[]),
             i.label, (i.p = ${actorPerson}::uuid) IS TRUE, ${actor}::uuid, ${actor}::uuid,
             CURRENT_TIMESTAMP
      FROM unnest(${creates.map((c) => c.id)}::uuid[],
                  ${creates.map((c) => c.assignment.id)}::uuid[],
                  ${creates.map((c) => c.assignment.person_id)}::uuid[],
                  ${creates.map((c) => c.assignment.program_id)}::uuid[],
                  ${creates.map((c) => c.assignment.position_id)}::uuid[],
                  ${creates.map((c) => c.workLocationId)}::uuid[],
                  ${creates.map((c) => c.slotId)}::uuid[],
                  ${creates.map((c) => c.succeeds)}::uuid[],
                  ${creates.map((c) => c.localDate)}::date[],
                  ${creates.map((c) => c.localStartTime)}::time[],
                  ${creates.map((c) => c.localEndTime)}::time[],
                  ${creates.map((c) => c.duty.startAt)}::timestamptz[],
                  ${creates.map((c) => c.duty.endAt)}::timestamptz[],
                  ${creates.map((c) => c.duty.dstFlags.join(','))}::text[],
                  ${creates.map((c) => c.label)}::text[])
        AS i(id, a, p, prog, pos, loc, slot, succ, d, st, et, sa, ea, flags, label)`;
    await this.snapshotDuties(
      tx,
      creates.map((c) => ({ id: c.id, reason: 'CREATED', category: null })),
      note,
      actor,
      correlationId,
    );
  }
}
