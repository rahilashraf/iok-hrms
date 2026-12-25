import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  EligibilityFinding,
  ImpactAction,
  MoveFutureDutiesPreview,
  MoveFutureDutiesPreviewQuery,
  MoveFutureDutiesRequest,
  MoveFutureDutiesResponse,
  MoveHeldReason,
  MoveTemplatePreview,
  ScheduleImpact,
  ScheduleImpactPreview,
  ScheduleImpactQuery,
  ScheduleResolution,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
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
  undeliverableOf,
  undeliverableView,
} from '../notifications/notices.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assignmentVisibleSql, coverageFor, nonSelf } from '../workforce/scope-coverage.js';
import {
  eligibilityOutcome,
  enforcementActive,
  evaluateDuties,
  findingsOf,
} from './eligibility.js';
import { type OverlapCounterpart, publicationOverlapCheck } from './overlap-detection.js';
import { BusyTally, hiddenCommitments, recordBusyDisclosure } from './busy-disclosure.js';
import { slotNeedsOrganizationSql } from './slot-management.js';
import { type Interval, localTimeOf, subtract } from './coverage-intervals.js';
import {
  assessCoverageItems,
  assessSubstitutes,
  dutyFacts,
  substituteFacts,
} from './coverage-substitute.js';
import { CoverageService } from './coverage.service.js';
import { writePublication } from './publication-writer.js';
import { lockLatePersonsNowait, personsOfAssignments } from '../attendance/person-locks.js';
import {
  assignmentChangeRanges,
  epbDaysOfSpans,
  occurrencePersons,
  personEpbDays,
  publishedFacts,
  spansOf,
} from '../attendance/schedule-evidence.js';
import { lockPresencePersons } from '../attendance-presence/presence-reconciliation.js';
import { scheduleAccess, scheduleVisibleSql, scheduleWorkingSql } from './scheduling-access.js';
import { cancelDutyCoverage, mapScheduleDatabaseErrors, timeFromDb } from './scheduling.service.js';
import { uuid7 } from './uuid7.js';
import { addDays } from './wall-time.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

/** One Phase 2 change that may strand schedules (ARCHITECTURE §9, R4.2). */
export interface ImpactChange {
  readonly assignmentId: string;
  readonly change: ScheduleImpact['change'];
  /** END: the new last day; START_LATER: the new first day. */
  readonly date?: string;
  /** TRANSFER: the new program. */
  readonly toProgramId?: string;
}

interface DutyRow {
  id: string;
  assignment_id: string;
  person_id: string;
  program_id: string;
  slot_id: string | null;
  template_id: string | null;
  local_date: Date;
  local_start_time: Date;
  local_end_time: Date;
  start_at: Date;
  end_at: Date;
  /** Published start, if published (a change has started if either start has passed). */
  published_start_at: Date | null;
  published_end_at: Date | null;
  /** The slot's management, for slot duties (organization-managed slots: SM1). */
  slot_management: 'PROGRAM' | 'ORGANIZATION' | null;
  status: 'DRAFT' | 'PUBLISHED' | 'CANCELLED';
  revision: number;
  published_revision: number | null;
  published_live: boolean;
  version: number;
  /** Outside the new dates (END, START_LATER, CANCEL), as opposed to a transfer only. */
  dates: boolean;
}

/** Batch 3.4B: a confirmed coverage of an affected duty (H2/H3), or coverage provided (S1). */
interface CoverageItem {
  id: string;
  occurrence_id: string;
  requirement_id: string;
  substitute_assignment_id: string;
  substitute_person_id: string;
  program_id: string;
  start_at: Date;
  end_at: Date;
  status: string;
  published_status: string | null;
  published_revision: number | null;
  revision: number;
  pay_arrangement: string;
  version: number;
  local_date: Date;
  local_start_time: Date;
  local_end_time: Date;
  /** The covered duty's assignment (S1: whose duty it is). */
  holder_assignment_id: string;
  slot_id: string | null;
}

/** R4.2 category of an affected duty. */
type DutyCategory = 'H1' | 'H2' | 'H3';

/**
 * Batch 3.8D, P38C-T2 (Owner approval of Option B, 2026-11-17): the `scheduleResolution` field
 * that governs one affected duty. Every resolution path (validation, targets, the duty loop and
 * the template copy) uses this one rule, so no field is applied to another field's duties.
 */
type DutyRoute = 'uncovered' | 'partlyCovered' | 'fullyCovered' | 'transfer' | 'slotDuties';

/** Batch 3.4B: a part of a duty that becomes a successor on another assignment. */
interface Part {
  duty: DutyRow;
  toAssignmentId: string;
  start: Date;
  end: Date;
  /** The confirmed coverage it replaces (ATTRIBUTE_TO_SUBSTITUTE), or null (an uncovered piece). */
  coverageId: string | null;
}

type TemplateAction = 'END' | 'CANCEL' | 'END_AND_COPY' | 'CANCEL_AND_COPY';

interface TemplateRow {
  id: string;
  assignment_id: string;
  status: 'DRAFT' | 'ACTIVE' | 'ENDED' | 'CANCELLED';
  start_date: Date;
  end_date: Date | null;
  /** The last date already created as duties (P38C-T1: a copy starts after it). */
  materialized_through: Date | null;
  version: number;
  action: TemplateAction | null;
  /** END / START_LATER cut, or the transfer's program. */
  cut: string | null;
  to_program_id: string | null;
  /** For *_AND_COPY: the DRAFT copy's first and last day (review H3: all changes combined). */
  copy_from: string | null;
  copy_until: string | null;
}

/** Batch 3.8C (D-2): an assignment of a move, as locked by `authorizeMove`. */
interface MoveAssignment {
  id: string;
  person_id: string;
  program_id: string;
  version: number;
  start_date: Date;
  end_date: Date | null;
}

/** Batch 3.8C (D-2): what happens to one source template in a move. */
interface MoveTemplatePlan {
  id: string;
  label: string | null;
  status: 'DRAFT' | 'ACTIVE';
  weekdays: number[];
  intervalWeeks: number;
  localStartTime: string;
  localEndTime: string;
  endDayOffset: number;
  version: number;
  action: MoveTemplatePreview['action'];
  endDate: string | null;
  successor: MoveTemplatePreview['successor'];
  notCarried: MoveTemplatePreview['notCarried'];
}

/** Batch 3.8C (D-2): a move's plan and, unless blocked, what it wrote. */
interface MoveOutcome {
  from: MoveAssignment;
  to: MoveAssignment;
  fromDate: string;
  cutoff: string;
  duties: (DutyRow & { label: string | null; end_day_offset: number })[];
  notMoved: { id: string; localDate: string }[];
  blockers: MoveFutureDutiesPreview['blockers'];
  templates: MoveTemplatePlan[];
  successors: { id: string; from: string; publish: boolean }[];
  templateSuccessors: { from: string; to: string | null }[];
  publishedOriginals: string[];
  publishedSuccessors: Set<string>;
  held: Map<string, MoveHeldReason[]>;
  /** D-5: the other sides of the overlaps behind OVERLAP_* held reasons (never returned). */
  overlapCounterparts: readonly OverlapCounterpart[];
  findings: EligibilityFinding[];
  enforcement: boolean;
  undeliverable: ReadonlyMap<string, UndeliverableReason>;
  publicationId: string | null;
  /** Batch 4.5B-1 (Q9): attendance Person-days the move's publication requests. */
  attendanceDays: number;
}

/** The impact of a set of changes, computed under the caller's locks (or unlocked, preview). */
interface ImpactState {
  readonly changes: readonly ImpactChange[];
  readonly duties: DutyRow[];
  /** Affected duties that have started (END, START_LATER, CANCEL: refused, owner decision ST). */
  readonly started: DutyRow[];
  readonly startedCoverage: number;
  /** S37: a CANCEL with a published (or started) duty is refused; END it instead. */
  readonly cancelBlocked: boolean;
  readonly templates: TemplateRow[];
  /** Batch 3.4B: each affected duty's category and its confirmed coverage (H2, H3). */
  readonly categories: ReadonlyMap<string, DutyCategory>;
  readonly confirmed: readonly CoverageItem[];
  /** Batch 3.4B (S1): live coverage the changed assignments provide after the cut-off. */
  readonly provided: readonly CoverageItem[];
  /** START_LATER with an ACTIVE template that began before: no automatic resolution. */
  readonly unresolvableTemplates: number;
  readonly token: string;
}

/** What the Phase 2 path must apply after its own write (same transaction). */
export interface ImpactPlan {
  readonly state: ImpactState;
  readonly resolution: ScheduleResolution;
  readonly reason: string;
}

/** Context the Phase 2 path provides (its transaction, grants and date). */
export interface ImpactContext {
  readonly tx: Tx;
  readonly auth: AuthContext;
  readonly grants: readonly EffectiveGrant[];
  readonly today: string;
  /** The request's Idempotency-Key (recorded on the resolution, review F5). */
  readonly key?: string | null;
  /**
   * Batch 4.1A (H1): the authoritative instant of a position or program change. When given,
   * the "not yet started" cut (rule TR) uses it, so the cut, the workforce revision and the
   * assignment context history share one instant. Otherwise the injected clock is read.
   */
  readonly transitionAt?: Date;
}

/** A duty has started when its working or its published start has passed (review L2). */
export function dutyStarted(
  d: { start_at: Date; published_start_at: Date | null },
  now: Date,
): boolean {
  return d.start_at <= now || (d.published_start_at !== null && d.published_start_at <= now);
}

const CATEGORY: Record<ScheduleImpact['change'], 'ASSIGNMENT_ENDED' | 'PROGRAM_CHANGE'> = {
  END: 'ASSIGNMENT_ENDED',
  START_LATER: 'ASSIGNMENT_ENDED',
  CANCEL: 'ASSIGNMENT_ENDED',
  TRANSFER: 'PROGRAM_CHANGE',
};

/**
 * Workforce impact (Phase 3, Batch 3.2; R4, S16, S17, S36, S37, S41; API-CONTRACTS §8, §9.1).
 *
 * A Phase 2 change (assignment end, cancel, later start, transfer; engagement end or cancel)
 * that would strand duties or templates is refused with `409 SCHEDULE_IMPACT` and an impact
 * token, unless the request carries a `scheduleResolution` whose token still matches. Then the
 * Phase 2 change and the schedule resolution happen in ONE transaction, which the Phase 2 path
 * runs with the EXCLUSIVE access-control lock (C7, S41):
 *
 * - **H1** (every affected duty in 3.2): `CANCEL`, or `REASSIGN` to another assignment of the
 *   duty's program (a `SUCCESSION` successor). On a transfer, `MOVE_WITH_ASSIGNMENT` recreates
 *   each future duty on the same assignment in the new program; slot duties then need
 *   `slotDuties` (owner decision SL). Successors copy the PUBLISHED values of a published duty
 *   (an unpublished pending change is not published by a resolution) and the working values of
 *   a never-published draft.
 * - **T**: templates are ended at the cut-off (cancelled if they start after it); on a transfer
 *   they are also copied as `DRAFT` into the new program.
 * - Published originals' cancellations and their successors are published at once in one
 *   `IMPACT_RESOLUTION` publication; drafts stay drafts.
 * - **Deferred to Batch 3.4** (coverage): H2, H3, S1 and `ATTRIBUTE_TO_SUBSTITUTE`, `RELEASE`,
 *   `REASSIGN_COVERAGE`, `SUPERSEDED` (no coverage exists yet, so those categories are empty);
 *   eligibility checks on REASSIGN targets. Notifications are Batch 3.5.
 *
 * Started duties are never changed: an END or later start that would strand one, and any
 * CANCEL of an assignment with a published or started duty (S37), is `409
 * ASSIGNMENT_HAS_STARTED_DUTIES`. A transfer cuts at "not yet started" (owner decision TR):
 * started duties stay in the old program.
 */
@Injectable()
export class WorkforceImpactService {
  private readonly key: Buffer;
  private readonly moveKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    const secret = config.mfa.encryptionKeys[0];
    if (!secret) throw new Error('A server secret is required for schedule impact tokens');
    this.key = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms schedule impact token v1', 32),
    );
    this.moveKey = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms move preview token v1', 32),
    );
  }

  // -------------------------------------------------------------------------
  // Computing the impact
  // -------------------------------------------------------------------------

  private async compute(
    reader: Reader,
    changes: readonly ImpactChange[],
    at?: Date,
  ): Promise<ImpactState> {
    const now = at ?? this.clock.now();
    const duties = new Map<string, DutyRow>();
    const templates = new Map<string, TemplateRow>();
    const facts = new Map<
      string,
      {
        t: Omit<TemplateRow, 'action' | 'cut' | 'to_program_id' | 'copy_from' | 'copy_until'>;
        cancel: boolean;
        endDate?: string;
        startLater?: string;
        transferTo?: string | null;
      }
    >();
    let cancelBlocked = false;
    let unresolvableTemplates = 0;
    const provided = new Map<string, CoverageItem>();
    const providedStarted: CoverageItem[] = [];
    for (const c of changes) {
      // Batch 3.4B (S1): coverage the assignment provides. Dates as for duties; a transfer
      // strands coverage that has not started (the 3.2 transfer rule, owner decision TR).
      const coverCut =
        c.change === 'END'
          ? Prisma.sql`o.local_date > ${c.date}::date`
          : c.change === 'START_LATER'
            ? Prisma.sql`o.local_date < ${c.date}::date`
            : c.change === 'TRANSFER'
              ? Prisma.sql`c.start_at > ${now}::timestamptz`
              : Prisma.sql`TRUE`;
      for (const r of await WorkforceImpactService.coverageItems(
        reader,
        Prisma.sql`c.substitute_assignment_id = ${c.assignmentId}::uuid
          AND (c.status IN ('PROPOSED', 'DRAFT', 'CONFIRMED') OR c.published_status = 'CONFIRMED')
          AND ${coverCut}`,
      )) {
        provided.set(r.id, r);
        if (c.change !== 'TRANSFER' && r.start_at <= now) providedStarted.push(r);
      }
      if (c.change === 'CANCEL') {
        const blocked = await reader.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM coverage_assignments c
          WHERE c.substitute_assignment_id = ${c.assignmentId}::uuid
            AND (c.published_revision IS NOT NULL
                 OR (c.status IN ('PROPOSED', 'DRAFT', 'CONFIRMED')
                     AND c.start_at <= ${now}::timestamptz))`;
        if (Number(blocked[0]?.n ?? 0n) > 0) cancelBlocked = true;
      }
      const cut =
        c.change === 'END'
          ? Prisma.sql`o.local_date > ${c.date}::date`
          : c.change === 'START_LATER'
            ? Prisma.sql`o.local_date < ${c.date}::date`
            : c.change === 'TRANSFER'
              ? Prisma.sql`least(o.start_at, coalesce(o.published_start_at, o.start_at)) > ${now}::timestamptz`
              : Prisma.sql`TRUE`;
      const rows = await reader.$queryRaw<Omit<DutyRow, 'dates'>[]>`
        SELECT o.id, o.assignment_id, o.person_id, o.program_id, o.slot_id, o.template_id,
               o.local_date, o.local_start_time, o.local_end_time, o.start_at, o.end_at,
               o.published_start_at, o.published_end_at,
               -- Batch 4.5B-1 (PB11): ORGANIZATION when the working OR the published management
               -- is (an inconsistent published state fails closed).
               CASE WHEN o.slot_id IS NULL THEN NULL
                    WHEN ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'), { failClosed: true })}
                    THEN 'ORGANIZATION' ELSE 'PROGRAM' END AS slot_management,
               o.status::text AS status, o.revision, o.published_revision, o.published_live,
               o.version
        FROM shift_occurrences o
        WHERE o.assignment_id = ${c.assignmentId}::uuid
          AND (o.status <> 'CANCELLED' OR o.published_live) AND ${cut}
        ORDER BY o.id`;
      for (const r of rows) {
        const dates = c.change !== 'TRANSFER';
        const prior = duties.get(r.id);
        duties.set(r.id, { ...r, dates: dates || (prior?.dates ?? false) });
      }
      if (c.change === 'CANCEL') {
        const blocked = await reader.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM shift_occurrences o
          WHERE o.assignment_id = ${c.assignmentId}::uuid
            AND (o.published_revision IS NOT NULL
                 OR (o.status <> 'CANCELLED' AND o.start_at <= ${now}::timestamptz))`;
        if (Number(blocked[0]?.n ?? 0n) > 0) cancelBlocked = true;
      }
      const tRows = await reader.$queryRaw<
        Omit<TemplateRow, 'action' | 'cut' | 'to_program_id' | 'copy_from' | 'copy_until'>[]
      >`
        SELECT t.id, t.assignment_id, t.status::text AS status, t.start_date, t.end_date,
               t.materialized_through, t.version
        FROM schedule_templates t
        WHERE t.assignment_id = ${c.assignmentId}::uuid AND t.status IN ('DRAFT', 'ACTIVE')
        ORDER BY t.id`;
      for (const t of tRows) {
        const f = facts.get(t.id) ?? { t, cancel: false };
        if (c.change === 'END' && c.date) {
          f.endDate = f.endDate && f.endDate < c.date ? f.endDate : c.date;
        } else if (c.change === 'START_LATER' && c.date) {
          f.startLater = f.startLater && f.startLater > c.date ? f.startLater : c.date;
        } else if (c.change === 'CANCEL') {
          f.cancel = true;
        } else if (c.change === 'TRANSFER') {
          f.transferTo = c.toProgramId ?? null;
        }
        facts.set(t.id, f);
      }
    }
    // Review H3: the template's action is decided from ALL the changes of the request together
    // (a correction may transfer and change dates at once), never from the last one alone.
    const today = facts.size > 0 ? localDate(now, await this.timeZone(reader)) : '';
    for (const f of facts.values()) {
      const t = f.t;
      const start = fromDbDate(t.start_date);
      const end = t.end_date ? fromDbDate(t.end_date) : null;
      const until =
        [end, f.endDate ?? null].filter((x): x is string => x !== null).sort()[0] ?? null;
      let action: TemplateAction | null = null;
      let cut: string | null = null;
      let copyFrom: string | null = null;
      if (f.cancel) {
        action = 'CANCEL';
      } else if (f.transferTo !== undefined) {
        action = t.status === 'ACTIVE' && start <= today ? 'END_AND_COPY' : 'CANCEL_AND_COPY';
        cut = today;
        // P32-13: copied as a draft from tomorrow (at the earliest). When the resolution moves
        // the duties, `afterMovedDuties` starts the copy after the materialized dates (P38C-T1).
        copyFrom = [start, addDays(today, 1), f.startLater ?? start].sort().reverse()[0] ?? start;
      } else if (f.startLater && start < f.startLater) {
        if (t.status === 'ACTIVE') {
          unresolvableTemplates += 1;
          continue;
        }
        action = until !== null && until < f.startLater ? 'CANCEL' : 'CANCEL_AND_COPY';
        cut = f.startLater;
        copyFrom = f.startLater;
      } else if (f.endDate && (end === null || end > f.endDate)) {
        action = start > f.endDate ? 'CANCEL' : 'END';
        cut = f.endDate;
      }
      if (action === null) continue;
      // P38C-T1: nothing left to copy (the dates end first): no copy is made, and the action
      // says so (END or CANCEL), so the counts and the resolution record are truthful.
      if (
        (action === 'END_AND_COPY' || action === 'CANCEL_AND_COPY') &&
        until !== null &&
        copyFrom !== null &&
        until < copyFrom
      ) {
        action = action === 'END_AND_COPY' ? 'END' : 'CANCEL';
      }
      const copies = action === 'END_AND_COPY' || action === 'CANCEL_AND_COPY';
      templates.set(t.id, {
        ...t,
        action,
        cut,
        to_program_id: f.transferTo ?? null,
        copy_from: copies ? copyFrom : null,
        copy_until: copies ? until : null,
      });
    }
    const all = [...duties.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    // Review L2: a duty has started when its working OR published start has passed; a pending
    // cancellation of a started duty counts too (publishing it would change a started duty).
    const started = all.filter((d) => d.dates && dutyStarted(d, now));
    const tList = [...templates.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    // Batch 3.4B (R4.2): categories from CONFIRMED coverage (a pending release does not cover).
    const ids = all.filter((d) => d.status !== 'CANCELLED').map((d) => d.id);
    const confirmed =
      ids.length === 0
        ? []
        : await WorkforceImpactService.coverageItems(
            reader,
            Prisma.sql`c.occurrence_id = ANY(${ids}::uuid[]) AND c.status = 'CONFIRMED'`,
          );
    const categories = new Map<string, DutyCategory>();
    for (const d of all) {
      if (d.status === 'CANCELLED') continue;
      const mine = confirmed.filter((c) => c.occurrence_id === d.id);
      if (mine.length === 0) {
        categories.set(d.id, 'H1');
        continue;
      }
      const rest = subtract(
        [WorkforceImpactService.basis(d)],
        mine.map((c) => WorkforceImpactService.iv(c)),
      );
      categories.set(d.id, rest.length === 0 ? 'H3' : 'H2');
    }
    const versions =
      ids.length === 0
        ? []
        : await reader.$queryRaw<{ k: string }[]>`
            SELECT 'q' || id || ':' || version AS k FROM coverage_requirements
            WHERE occurrence_id = ANY(${ids}::uuid[])
            UNION ALL
            SELECT 'c' || id || ':' || version FROM coverage_assignments
            WHERE occurrence_id = ANY(${ids}::uuid[])
            ORDER BY 1`;
    const providedList = [...provided.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    return {
      changes,
      duties: all,
      started,
      // Batch 3.4B: started coverage after the cut-off is refused like a started duty.
      startedCoverage: providedStarted.length,
      cancelBlocked,
      templates: tList,
      categories,
      confirmed,
      provided: providedList,
      unresolvableTemplates,
      token: this.token(changes, all, tList, [
        ...versions.map((v) => v.k),
        ...providedList.map((c) => `p${c.id}:${c.version}`),
      ]),
    };
  }

  /** Batch 3.4B: coverage rows with their duty's date and times. */
  private static coverageItems(reader: Reader, where: Prisma.Sql): Promise<CoverageItem[]> {
    return reader.$queryRaw<CoverageItem[]>`
      SELECT c.id, c.occurrence_id, c.requirement_id, c.substitute_assignment_id,
             c.substitute_person_id, c.program_id, c.start_at, c.end_at, c.status::text AS status,
             c.published_status::text AS published_status, c.published_revision, c.revision,
             c.pay_arrangement::text AS pay_arrangement, c.version, o.local_date,
             o.local_start_time, o.local_end_time, o.assignment_id AS holder_assignment_id,
             o.slot_id
      FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
      WHERE ${where}
      ORDER BY c.id`;
  }

  private static iv(c: { start_at: Date; end_at: Date }): Interval {
    return { start: c.start_at.getTime(), end: c.end_at.getTime() };
  }

  /** The interval successors copy: the published one of a published duty, else the working. */
  private static basis(d: DutyRow): Interval {
    return d.published_live && d.published_start_at && d.published_end_at
      ? { start: d.published_start_at.getTime(), end: d.published_end_at.getTime() }
      : { start: d.start_at.getTime(), end: d.end_at.getTime() };
  }

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  /** HMAC of the change and every affected item's id and version (R4.2): stale = mismatch. */
  private token(
    changes: readonly ImpactChange[],
    duties: DutyRow[],
    templates: TemplateRow[],
    coverage: readonly string[],
  ) {
    const payload = JSON.stringify({
      c: [...changes]
        .map((c) => [c.assignmentId, c.change, c.date ?? null, c.toProgramId ?? null])
        .sort(),
      d: duties.map((d) => `${d.id}:${d.version}`),
      t: templates.map((t) => `${t.id}:${t.version}`),
      // Batch 3.4B (SA73): coverage assigned or changed between preview and submit is stale.
      v: coverage,
    });
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }

  private sameToken(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  }

  private static empty(s: ImpactState): boolean {
    return (
      s.duties.length === 0 &&
      s.templates.length === 0 &&
      s.unresolvableTemplates === 0 &&
      s.provided.length === 0
    );
  }

  private static summary(s: ImpactState): ScheduleImpact {
    const dates = [...s.duties, ...s.provided].map((d) => fromDbDate(d.local_date)).sort();
    return {
      change: s.changes[0]?.change ?? 'END',
      // Batch 3.4B: coverage the assignment provides (S1) counts as a scheduled commitment.
      occurrences: s.duties.length + s.provided.length,
      templates: s.templates.length + s.unresolvableTemplates,
      earliestDate: dates[0] ?? null,
    };
  }

  /** Readers of every affected assignment (schedule data is shown only to them, owner I1). */
  private async detailed(ctx: ImpactContext, s: ImpactState): Promise<boolean> {
    const ids = [...new Set(s.changes.map((c) => c.assignmentId))];
    const acc = await scheduleAccess(ctx.tx, ctx.auth, ctx.grants);
    const visible = await ctx.tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments a
      WHERE a.id = ANY(${ids}::uuid[]) AND ${scheduleVisibleSql(acc, 'a', ctx.today)}`;
    return Number(visible[0]?.n ?? 0n) === ids.length;
  }

  /**
   * Whether the caller may resolve: `schedules.manage` (working access) over every affected
   * assignment and duty (with its frozen program), and over the transfer's new program.
   */
  private async canResolve(
    reader: Reader,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    today: string,
    s: ImpactState,
  ): Promise<boolean> {
    const acc = await scheduleAccess(reader, auth, grants);
    const ids = [...new Set(s.changes.map((c) => c.assignmentId))];
    const rows = await reader.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments a
      WHERE a.id = ANY(${ids}::uuid[]) AND ${scheduleWorkingSql(acc, 'a', today)}`;
    if (Number(rows[0]?.n ?? 0n) !== ids.length) return false;
    const dutyIds = s.duties.map((d) => d.id);
    if (dutyIds.length > 0) {
      const covered = await reader.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
        WHERE o.id = ANY(${dutyIds}::uuid[])
          AND ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')}`;
      if (Number(covered[0]?.n ?? 0n) !== dutyIds.length) return false;
    }
    // Review M1 (SM1, P32-2): duties of organization-managed slots are changed only by an
    // organization-scope manager with organization-wide workforce.read, whatever the path.
    if (
      s.duties.some((d) => d.slot_management === 'ORGANIZATION') &&
      !(acc.manage.org && acc.workforceRead.org)
    ) {
      return false;
    }
    for (const c of s.changes) {
      if (c.change === 'TRANSFER' && c.toProgramId) {
        if (!(acc.manage.org || acc.manage.programs.includes(c.toProgramId))) return false;
      }
    }
    // Batch 3.4B: the duties S1 coverage covers, and the substitutes' assignments that H2/H3
    // attribution would give duties to, are managed by the caller too.
    const covered = [...new Set(s.provided.map((c) => c.occurrence_id))];
    if (covered.length > 0) {
      const n = await reader.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
        WHERE o.id = ANY(${covered}::uuid[])
          AND ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')}
          AND (o.slot_id IS NULL OR ${acc.manage.org && acc.workforceRead.org}
               OR NOT ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'), { failClosed: true })})`;
      if (Number(n[0]?.n ?? 0n) !== covered.length) return false;
    }
    const subs = [
      ...new Set([...s.confirmed, ...s.provided].map((c) => c.substitute_assignment_id)),
    ];
    if (subs.length > 0) {
      const n = await reader.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM assignments a
        WHERE a.id = ANY(${subs}::uuid[]) AND ${scheduleWorkingSql(acc, 'a', today)}`;
      if (Number(n[0]?.n ?? 0n) !== subs.length) return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // The Phase 2 hook
  // -------------------------------------------------------------------------

  /**
   * Called by the Phase 2 paths after their row locks and checks, before any write. Returns
   * `null` when nothing is affected (Phase 2 behaves exactly as before), or the plan to
   * {@link apply} after the Phase 2 write. Refuses otherwise (nothing written):
   * `ASSIGNMENT_HAS_STARTED_DUTIES`, `SCHEDULE_IMPACT` (no resolution, with the token when the
   * caller may resolve), `SCHEDULE_IMPACT_CHANGED` (stale token, with a fresh one),
   * `FORBIDDEN` (no schedule authority, or the actor is involved, R6) and `VALIDATION_FAILED`
   * (incomplete resolution).
   */
  async prepare(
    ctx: ImpactContext,
    changes: readonly ImpactChange[],
    resolution: ScheduleResolution | undefined,
    reason: string,
  ): Promise<ImpactPlan | null> {
    if (changes.length === 0) return null;
    const s = await this.compute(ctx.tx, changes, ctx.transitionAt);
    if (WorkforceImpactService.empty(s)) return null;
    const detailed = await this.detailed(ctx, s);
    if (s.started.length > 0 || s.startedCoverage > 0 || s.cancelBlocked) {
      throw new AccessRefusal(
        'ASSIGNMENT_HAS_STARTED_DUTIES',
        s.cancelBlocked
          ? 'This assignment has published or started duties, so it was not entered in error. End it instead.'
          : detailed
            ? `${s.started.length + s.startedCoverage} duty(ies) or coverage after the cut-off have already started and cannot be changed. Choose a later date.`
            : 'Duties after the cut-off have already started and cannot be changed. Choose a later date.',
        undefined,
        detailed
          ? {
              schedule: {
                scheduleImpact: {
                  ...WorkforceImpactService.summary(s),
                  startedOccurrences: s.started.length + s.startedCoverage,
                },
              },
            }
          : {},
      );
    }
    const resolvable = await this.canResolve(ctx.tx, ctx.auth, ctx.grants, ctx.today, s);
    if (s.unresolvableTemplates > 0) {
      throw new AccessRefusal(
        'SCHEDULE_IMPACT',
        'An active schedule template starts before the new start date. End it (and create a new one) first.',
        undefined,
        detailed ? { schedule: { scheduleImpact: WorkforceImpactService.summary(s) } } : {},
      );
    }
    const impact = (): ScheduleImpact => ({
      ...WorkforceImpactService.summary(s),
      ...(resolvable ? { impactToken: s.token } : {}),
    });
    if (!resolution) {
      if (!detailed) {
        throw new AccessRefusal(
          'SCHEDULE_IMPACT',
          'This change would affect scheduled duties or schedule templates. Ask a schedule manager to resolve them.',
        );
      }
      const summary = WorkforceImpactService.summary(s);
      const parts = [
        ...(summary.occurrences > 0 ? [`${summary.occurrences} scheduled duty(ies)`] : []),
        ...(summary.templates > 0 ? [`${summary.templates} schedule template(s)`] : []),
      ];
      throw new AccessRefusal(
        'SCHEDULE_IMPACT',
        `This change would leave ${parts.join(' and ')} outside the assignment${
          summary.earliestDate ? ` (from ${summary.earliestDate})` : ''
        }. Resend it with a scheduleResolution, or resolve them first.`,
        undefined,
        { schedule: { scheduleImpact: impact() } },
      );
    }
    if (!resolvable) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Resolving this schedule impact needs schedule management over every affected duty.',
        {
          action: 'access.denied',
          details: { required: ['schedules.manage'], where: 'schedule:impact_resolution' },
        },
      );
    }
    if (!this.sameToken(resolution.impactToken, s.token)) {
      throw new AccessRefusal(
        'SCHEDULE_IMPACT_CHANGED',
        'The affected schedule changed since the preview. Review the new impact and resend.',
        undefined,
        // Review H2: the fresh impact only for callers entitled to schedule details.
        detailed ? { schedule: { scheduleImpact: impact() } } : {},
      );
    }
    await this.assertNotInvolved(ctx, s, resolution);
    this.assertComplete(s, resolution);
    await this.assertTargets(ctx, s, resolution);
    return { state: s, resolution, reason };
  }

  /** R6: never one's own (the actor's Person holds an affected or target assignment). */
  private async assertNotInvolved(
    ctx: ImpactContext,
    s: ImpactState,
    r: ScheduleResolution,
  ): Promise<void> {
    const targets = [r.uncovered, r.slotDuties, r.partlyCovered?.uncovered]
      .filter((a): a is Extract<ImpactAction, { action: 'REASSIGN' }> => a?.action === 'REASSIGN')
      .map((a) => a.toAssignmentId);
    // Batch 3.4B (R6.1): the substitutes of affected coverage and a REASSIGN_COVERAGE target are
    // involved too; so are the holders of the duties S1 coverage covers.
    const coverageTargets = [
      ...s.confirmed.map((c) => c.substitute_assignment_id),
      ...s.provided.map((c) => c.holder_assignment_id),
      ...(r.providedCoverage?.action === 'REASSIGN_COVERAGE'
        ? [r.providedCoverage.toAssignmentId]
        : []),
    ];
    const ids = [
      ...new Set([...s.changes.map((c) => c.assignmentId), ...targets, ...coverageTargets]),
    ];
    const rows = await ctx.tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments a JOIN users u ON u.person_id = a.person_id
      WHERE a.id = ANY(${ids}::uuid[]) AND u.id = ${ctx.auth.user.id}::uuid`;
    if (Number(rows[0]?.n ?? 0n) > 0) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot resolve a schedule impact that involves your own duties. Ask another manager.',
        {
          action: 'access.denied',
          details: { required: ['schedules.manage'], where: 'schedule:own_impact' },
        },
      );
    }
  }

  /**
   * Batch 3.8D, P38C-T2 (Option B): the field that governs a duty.
   *
   * - A duty outside the new dates (`dates`), or any duty when no `transfer` is chosen, uses its
   *   coverage category: H1 `uncovered`, H2 `partlyCovered`, H3 `fullyCovered`.
   * - A duty affected only by the transfer, when `transfer: MOVE_WITH_ASSIGNMENT` is chosen,
   *   moves with the assignment (its coverage superseded, R4.5); a responsibility-slot duty uses
   *   `slotDuties` instead (owner decision SL). Pure.
   */
  static route(d: DutyRow, category: DutyCategory, r: ScheduleResolution): DutyRoute {
    if (d.dates || !r.transfer) {
      return category === 'H2' ? 'partlyCovered' : category === 'H3' ? 'fullyCovered' : 'uncovered';
    }
    return d.slot_id !== null ? 'slotDuties' : 'transfer';
  }

  private assertComplete(s: ImpactState, r: ScheduleResolution): void {
    const live = s.duties.filter((d) => d.status !== 'CANCELLED');
    const missing = (path: string, message: string) =>
      new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [{ location: 'body', path: `scheduleResolution.${path}`, code: 'custom', message }],
      });
    const routed = live.map((d) => ({
      d,
      route: WorkforceImpactService.route(d, s.categories.get(d.id) ?? 'H1', r),
    }));
    const uses = (route: DutyRoute) => routed.filter((x) => x.route === route);
    if (r.transfer && !s.changes.some((c) => c.change === 'TRANSFER')) {
      throw missing('transfer', 'only for a program transfer');
    }
    // P38C-T2: `slotDuties` resolves slot duties that move with the transfer; without `transfer`
    // they use `uncovered`, so a `slotDuties` choice would be silently overridden.
    if (r.slotDuties && !r.transfer) {
      throw missing('slotDuties', 'only with transfer: MOVE_WITH_ASSIGNMENT');
    }
    if (uses('uncovered').some((x) => x.d.dates) && !r.uncovered) {
      throw missing('uncovered', 'required: choose CANCEL or REASSIGN for the affected duties');
    }
    // Batch 3.4B (R4.3): partly and fully covered duties, and coverage the assignment provides.
    if (uses('partlyCovered').length > 0 && !r.partlyCovered) {
      throw missing(
        'partlyCovered',
        'required: the covered parts go to their substitutes (ATTRIBUTE_TO_SUBSTITUTE); choose CANCEL or REASSIGN for the rest',
      );
    }
    if (uses('fullyCovered').length > 0 && !r.fullyCovered) {
      throw missing('fullyCovered', 'required: choose ATTRIBUTE_TO_SUBSTITUTE or CANCEL');
    }
    if (s.provided.length > 0 && !r.providedCoverage) {
      throw missing(
        'providedCoverage',
        'required: coverage this assignment provides must be released or reassigned (RELEASE or REASSIGN_COVERAGE)',
      );
    }
    // Duties affected only by the transfer, with no transfer choice: MOVE or uncovered.
    if (uses('uncovered').some((x) => !x.d.dates) && !r.uncovered) {
      throw missing('transfer', 'required: choose MOVE_WITH_ASSIGNMENT, or uncovered');
    }
    if (uses('slotDuties').length > 0 && !r.slotDuties) {
      // Owner decision SL (2026-11-10): a slot belongs to its program.
      throw missing(
        'slotDuties',
        'required: responsibility-slot duties stay in their program; choose CANCEL or REASSIGN',
      );
    }
    // P38C-T2 (Owner rule: no field silently overrides an explicit choice). With `transfer`, the
    // duties it moves are not resolved by `uncovered`, `partlyCovered`, `fullyCovered` or
    // `slotDuties`; a field that would apply to no duty is refused instead of ignored.
    if (r.transfer) {
      const unused: [DutyRoute, unknown, string][] = [
        ['uncovered', r.uncovered, 'duties outside the new dates'],
        ['partlyCovered', r.partlyCovered, 'partly covered duties outside the new dates'],
        ['fullyCovered', r.fullyCovered, 'fully covered duties outside the new dates'],
        ['slotDuties', r.slotDuties, 'responsibility-slot duties that move with the transfer'],
      ];
      for (const [route, value, what] of unused) {
        if (value !== undefined && uses(route).length === 0) {
          throw missing(
            route,
            `not used: with transfer: MOVE_WITH_ASSIGNMENT this applies only to ${what}, and there are none`,
          );
        }
      }
    }
  }

  /** A REASSIGN target: ACTIVE, another assignment, in each reassigned duty's program. */
  private async assertTargets(
    ctx: ImpactContext,
    s: ImpactState,
    r: ScheduleResolution,
  ): Promise<void> {
    const acc = await scheduleAccess(ctx.tx, ctx.auth, ctx.grants);
    for (const [path, action] of [
      ['uncovered', r.uncovered],
      ['slotDuties', r.slotDuties],
      ['partlyCovered.uncovered', r.partlyCovered?.uncovered],
    ] as const) {
      if (action?.action !== 'REASSIGN') continue;
      const rows = await ctx.tx.$queryRaw<
        { program_id: string; status: string; working: boolean }[]
      >`
        SELECT a.program_id, a.status::text AS status,
               ${scheduleWorkingSql(acc, 'a', ctx.today)} AS working
        FROM assignments a WHERE a.id = ${action.toAssignmentId}::uuid FOR SHARE`;
      const t = rows[0];
      const invalid = (message: string) =>
        new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
          errors: [
            {
              location: 'body',
              path: `scheduleResolution.${path}.toAssignmentId`,
              code: 'custom',
              message,
            },
          ],
        });
      if (!t || !t.working) throw invalid('no assignment you can schedule with this ID');
      if (t.status !== 'ACTIVE') throw invalid('the target assignment is not active');
      if (s.changes.some((c) => c.assignmentId === action.toAssignmentId)) {
        throw invalid('the target is one of the changed assignments');
      }
      // P38C-T2: only the duties this field actually resolves (pending cancellations are
      // rewritten, never reassigned; H2 uncovered parts go to `partlyCovered`'s target).
      const route: DutyRoute = path === 'partlyCovered.uncovered' ? 'partlyCovered' : path;
      const affected = s.duties.filter(
        (d) =>
          d.status !== 'CANCELLED' &&
          WorkforceImpactService.route(d, s.categories.get(d.id) ?? 'H1', r) === route,
      );
      if (affected.some((d) => d.program_id !== t.program_id)) {
        throw invalid('a reassigned duty stays in its program: choose an assignment there');
      }
    }
    // Batch 3.4B (R4.3 S1, P34B-9): REASSIGN_COVERAGE goes to another eligible substitute
    // assignment in each coverage's program (S12–S14 and blocking requirements: refused).
    if (r.providedCoverage?.action === 'REASSIGN_COVERAGE') {
      const target = r.providedCoverage.toAssignmentId;
      const invalid = (message: string) =>
        new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
          errors: [
            {
              location: 'body',
              path: 'scheduleResolution.providedCoverage.toAssignmentId',
              code: 'custom',
              message,
            },
          ],
        });
      const rows = await ctx.tx.$queryRaw<{ working: boolean }[]>`
        SELECT ${scheduleWorkingSql(acc, 'a', ctx.today)} AS working
        FROM assignments a WHERE a.id = ${target}::uuid FOR SHARE`;
      if (rows[0]?.working !== true) throw invalid('no assignment you can schedule with this ID');
      if (s.changes.some((c) => c.assignmentId === target)) {
        throw invalid('the target is one of the changed assignments');
      }
      const sub = (await substituteFacts(ctx.tx, [target])).get(target);
      if (!sub) throw invalid('no assignment you can schedule with this ID');
      const active = await enforcementActive(ctx.tx);
      for (const c of s.provided) {
        const duty = await dutyFacts(ctx.tx, c.occurrence_id);
        if (!duty) continue;
        const a = (await assessSubstitutes(ctx.tx, duty, [sub], active)).get(target);
        if (a && a.refusals.length > 0) {
          throw new AccessRefusal(
            'NOT_ELIGIBLE',
            'The coverage target cannot cover one of the duties. Nothing was changed.',
            undefined,
            { schedule: { coverageRefusals: a.refusals, eligibilityFindings: a.findings } },
          );
        }
      }
    }
  }

  /**
   * Applies a prepared plan AFTER the Phase 2 write, in the same transaction (the exclusive
   * access lock held): duty cancellations and successors, template ends and copies, one
   * `IMPACT_RESOLUTION` publication, the resolution record and its audit event.
   */
  /**
   * Batch 3.5 (R5.2, P35-11): a publication made by a resolution or a move notifies people; any
   * the caller covers who cannot see the notice must be acknowledged (`409
   * WARNINGS_UNACKNOWLEDGED` with the list; the transaction rolls back).
   */
  private async requireUndeliverableAcknowledged(
    ctx: { tx: Tx; auth: AuthContext; grants: readonly EffectiveGrant[]; today: string },
    reasons: ReadonlyMap<string, UndeliverableReason>,
    acknowledged: readonly string[],
  ): Promise<void> {
    if (reasons.size === 0 || acknowledged.includes('UNDELIVERABLE_RECIPIENTS')) return;
    const undeliverable = await undeliverableView(
      this.authz,
      ctx.tx,
      ctx.auth,
      ctx.grants,
      ctx.today,
      reasons,
    );
    if (undeliverable.count === 0) return;
    throw new AccessRefusal(
      'WARNINGS_UNACKNOWLEDGED',
      'Some people affected cannot see in-app notices. Acknowledge UNDELIVERABLE_RECIPIENTS (acknowledgeWarnings) and try again. Nothing was changed.',
      undefined,
      {
        schedule: {
          publicationWarnings: [
            {
              code: 'UNDELIVERABLE_RECIPIENTS',
              subjectIds: undeliverable.people.map((p) => p.personId),
            },
          ],
          undeliverable,
        },
      },
    );
  }

  async apply(ctx: ImpactContext, plan: ImpactPlan): Promise<{ publicationId: string | null }> {
    const { state: s, resolution: r } = plan;
    const actor = ctx.auth.user.id;
    const note = redactFreeText(plan.reason).slice(0, 500);
    const correlationId = getRequestContext()?.correlationId ?? null;
    const transfer = s.changes.find((c) => c.change === 'TRANSFER');
    // Lock the duties (ascending); the exclusive access lock already excludes other writers.
    const ids = s.duties.map((d) => d.id);
    // Batch 4.4 (review F1): Persons with live presence confirmations of these duties first.
    // (Re-review R3) including the coverage this assignment provides on other holders' duties.
    // Batch 4.5B-1 (Q1, Q2): together with every other Person this resolution touches — the
    // REASSIGN and REASSIGN_COVERAGE targets, the substitutes that may receive successors, the
    // holders of the covered duties — in one ascending statement BEFORE any duty or coverage
    // lock. Those Persons used to be locked only later (the REASSIGN_COVERAGE target and the
    // successor holders), while this transaction held the duties: a substitute confirming one
    // of them held its Person and waited for the duty, and the two transactions deadlocked.
    await lockPresencePersons(ctx.tx, {
      occurrenceIds: ids,
      coverageIds: s.provided.map((c) => c.id),
      personIds: await WorkforceImpactService.resolutionPersons(ctx.tx, s, r),
    });
    if (ids.length > 0) {
      await ctx.tx
        .$queryRaw`SELECT id FROM shift_occurrences WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    const cancelled: DutyRow[] = [];
    // Review F2: a pending (unpublished) cancellation of a published duty is rewritten as the
    // resolution's own cancellation with the PUBLISHED values before it is published, so no
    // other manager's unpublished values (times, label, location, note) are published.
    const pendingCancellations = s.duties.filter(
      (d) => d.status === 'CANCELLED' && d.published_live,
    );
    const successors: { duty: DutyRow; toAssignmentId: string; keepSlot: boolean }[] = [];
    // Batch 3.4B (R4.3 H2/H3): parts of duties that become duties of their substitutes
    // (ATTRIBUTE_TO_SUBSTITUTE) or of a REASSIGN target (H2's uncovered pieces).
    const parts: Part[] = [];
    for (const d of s.duties) {
      if (d.status === 'CANCELLED') continue; // a pending cancellation: rewritten below
      cancelled.push(d);
      const category = s.categories.get(d.id) ?? 'H1';
      const route = WorkforceImpactService.route(d, category, r);
      if (route === 'partlyCovered' || route === 'fullyCovered') {
        const mine = s.confirmed.filter((c) => c.occurrence_id === d.id);
        const attribute =
          category === 'H3'
            ? r.fullyCovered?.action === 'ATTRIBUTE_TO_SUBSTITUTE'
            : r.partlyCovered?.covered === 'ATTRIBUTE_TO_SUBSTITUTE';
        if (attribute) {
          for (const c of mine) {
            parts.push({
              duty: d,
              toAssignmentId: c.substitute_assignment_id,
              start: c.start_at,
              end: c.end_at,
              coverageId: c.id,
            });
          }
        }
        if (category === 'H2' && r.partlyCovered?.uncovered.action === 'REASSIGN') {
          const target = r.partlyCovered.uncovered.toAssignmentId;
          for (const piece of subtract(
            [WorkforceImpactService.basis(d)],
            mine.map((c) => WorkforceImpactService.iv(c)),
          )) {
            parts.push({
              duty: d,
              toAssignmentId: target,
              start: new Date(piece.start),
              end: new Date(piece.end),
              coverageId: null,
            });
          }
        }
        continue;
      }
      // P38C-T2 (Option B): each duty takes the action of the field that governs it.
      const action: ImpactAction | 'MOVE' =
        route === 'uncovered'
          ? (r.uncovered as ImpactAction)
          : route === 'slotDuties'
            ? (r.slotDuties as ImpactAction)
            : 'MOVE';
      if (action === 'MOVE') {
        successors.push({ duty: d, toAssignmentId: d.assignment_id, keepSlot: false });
      } else if (action.action === 'REASSIGN') {
        successors.push({ duty: d, toAssignmentId: action.toAssignmentId, keepSlot: true });
      }
    }
    const rewritten = [...cancelled, ...pendingCancellations];
    if (rewritten.length > 0) {
      // Batch 3.8D (review F8): a duty affected only by the transfer is cancelled as a program
      // change; a duty outside the new dates as the assignment's end (as before).
      const category = CATEGORY.END;
      const programChangeIds = transfer ? rewritten.filter((d) => !d.dates).map((d) => d.id) : [];
      const cancelIds = rewritten.map((d) => d.id);
      await ctx.tx.$executeRaw`
        WITH u AS (
          UPDATE shift_occurrences o SET status = 'CANCELLED',
            -- Review L1: a published original's cancellation carries its PUBLISHED values (an
            -- unpublished pending change is never published by a resolution).
            work_location_id = CASE WHEN p.revision IS NULL THEN o.work_location_id ELSE p.work_location_id END,
            local_start_time = coalesce(p.local_start_time, o.local_start_time),
            local_end_time = coalesce(p.local_end_time, o.local_end_time),
            end_day_offset = coalesce(p.end_day_offset, o.end_day_offset),
            start_at = coalesce(p.start_at, o.start_at), end_at = coalesce(p.end_at, o.end_at),
            dst_flags = coalesce(p.dst_flags, o.dst_flags),
            label = CASE WHEN p.revision IS NULL THEN o.label ELSE p.label END,
            detached = o.detached OR o.template_id IS NOT NULL, revision = o.revision + 1,
            version = o.version + 1, self_prepared = false, updated_by_id = ${actor}::uuid,
            updated_at = CURRENT_TIMESTAMP
          FROM shift_occurrences x
          LEFT JOIN shift_occurrence_revisions p
            ON p.occurrence_id = x.id AND p.revision = x.published_revision AND x.published_live
          WHERE x.id = o.id AND o.id = ANY(${cancelIds}::uuid[]) RETURNING o.*)
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
          program_id, position_id, work_location_id, template_id, slot_id, succeeds_occurrence_id,
          origin, local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
          dst_flags, label, detached, status, self_prepared, change_reason, cancellation_category,
          reason_note, actor_user_id, correlation_id)
        SELECT u.id, u.revision, u.assignment_id, u.person_id, u.program_id, u.position_id,
               u.work_location_id, u.template_id, u.slot_id, u.succeeds_occurrence_id, u.origin,
               u.local_date, u.local_start_time, u.local_end_time, u.end_day_offset, u.start_at,
               u.end_at, u.dst_flags, u.label, u.detached, u.status, u.self_prepared,
               'ASSIGNMENT_IMPACT',
               (CASE WHEN u.id = ANY(${programChangeIds}::uuid[]) THEN ${CATEGORY.TRANSFER}
                     ELSE ${category} END)::schedule_cancellation_category, ${note},
               ${actor}::uuid, ${correlationId}
        FROM u`;
    }
    // Batch 3.4B: the cancelled duties' requests and coverage are SUPERSEDED (R4.3; their
    // eligibility snapshots kept), before the successors that replace the covered parts.
    const superseded = await cancelDutyCoverage(
      ctx.tx,
      actor,
      cancelled.map((d) => d.id),
      'SUPERSEDED',
    );
    const created = await this.insertSuccessors(ctx.tx, successors, actor, note, correlationId);
    await WorkforceImpactService.assertReassignEligible(ctx.tx, successors, created);
    const createdParts = await this.insertPartSuccessors(ctx.tx, parts, actor, note, correlationId);
    await WorkforceImpactService.assertReassignEligible(
      ctx.tx,
      parts
        .filter((x) => x.coverageId === null)
        .map((x) => ({ duty: x.duty, toAssignmentId: x.toAssignmentId })),
      createdParts.filter((_, i) => parts[i]?.coverageId === null),
    );
    for (const [i, part] of parts.entries()) {
      const id = createdParts[i]?.id;
      if (part.coverageId && id) {
        await ctx.tx.$executeRaw`
          UPDATE coverage_assignments SET successor_occurrence_id = ${id}::uuid,
            version = version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
          WHERE id = ${part.coverageId}::uuid`;
      }
    }
    // Batch 3.4B (S1): coverage the changed assignments provide.
    const provided = await this.applyProvided(ctx, s, r, note);
    // Batch 3.8C correction P38C-T1: a transfer resolved with MOVE_WITH_ASSIGNMENT moves the
    // template's materialized future duties as one-off successors in the new program. Its DRAFT
    // copy then starts after the last materialized date, so activating it can never create those
    // dates a second time. Other resolutions keep the approved copy dates (P32-13).
    // Batch 3.8D, P38C-T2 (Option B): with `transfer`, every duty affected only by the transfer
    // moves (`route`), whatever else is sent; duties outside the new dates lie outside the copy's
    // window. Templates create no slot duties, so `slotDuties` does not matter here.
    const templates = r.transfer
      ? s.templates.map((t) => WorkforceImpactService.afterMovedDuties(t))
      : s.templates;
    await this.applyTemplates(ctx, templates, actor, note);
    // Publish what employees could see: the published originals (their cancellation) and the
    // successors of published originals. Drafts stay drafts.
    const publishOriginals = s.duties.filter((d) => d.published_revision !== null).map((d) => d.id);
    // Owner acceptance of P32-10 (review F1): the resolution itself publishes only what it
    // must (the cancellations of published duties, which I6 requires). A successor is a new
    // duty, published here only when the actor also holds schedules.publish covering it;
    // otherwise it stays a pending draft for a publisher.
    const publishSuccessors = await this.publishableSuccessors(
      ctx,
      [...created, ...createdParts],
      publishOriginals,
    );
    const toPublish = [...publishOriginals, ...publishSuccessors];
    // Batch 3.4B: the published originals' superseded requests and coverage, and the S1
    // coverage changes, publish with them (the database requires it: a published request
    // lies within a live published duty, published coverage within a released request).
    const coverageItems =
      publishOriginals.length === 0
        ? { requirementIds: [], coverageIds: [] }
        : await WorkforceImpactService.pendingCoverageOf(ctx.tx, publishOriginals);
    const coverageIds = [...new Set([...coverageItems.coverageIds, ...provided.publish])];
    let publicationId: string | null = null;
    if (toPublish.length > 0 || coverageIds.length > 0 || coverageItems.requirementIds.length > 0) {
      const written = await writePublication(ctx.tx, {
        kind: 'IMPACT_RESOLUTION',
        programId: null,
        from: null,
        to: null,
        occurrenceIds: toPublish,
        slotIds: [],
        requirementIds: coverageItems.requirementIds,
        coverageIds,
        actorUserId: actor,
      });
      publicationId = written.id;
      // Batch 3.5 (R5.2, P35-11): the resolution publishes, so notifying people without a
      // usable account needs the acknowledgement; otherwise everything rolls back.
      await this.requireUndeliverableAcknowledged(
        ctx,
        written.undeliverable,
        r.acknowledgeWarnings ?? [],
      );
    }
    const counts = {
      cancelled: cancelled.length,
      reassigned: successors.filter((x) => x.toAssignmentId !== x.duty.assignment_id).length,
      moved: successors.filter((x) => x.toAssignmentId === x.duty.assignment_id).length,
      pendingCancellationsPublished: pendingCancellations.length,
      successorsPublished: publishSuccessors.length,
      successorsLeftPending: created.length - publishSuccessors.length,
      templatesEnded: templates.filter((t) => t.action === 'END' || t.action === 'END_AND_COPY')
        .length,
      templatesCancelled: templates.filter(
        (t) => t.action === 'CANCEL' || t.action === 'CANCEL_AND_COPY',
      ).length,
      templatesCopied: templates.filter(
        (t) => t.action === 'END_AND_COPY' || t.action === 'CANCEL_AND_COPY',
      ).length,
      published: toPublish.length,
      // Batch 3.4B (R4.3).
      attributedToSubstitutes: parts.filter((x) => x.coverageId !== null).length,
      uncoveredPartsReassigned: parts.filter((x) => x.coverageId === null).length,
      coverageRequestsSuperseded: superseded.requirements,
      coverageSuperseded: superseded.released + superseded.cancelled,
      providedCoverageReleased: provided.released,
      providedCoverageReassigned: provided.reassigned,
      providedCoverageConfirmed: provided.confirmed,
    };
    const first = s.changes[0];
    const resolutionId = uuid7();
    await ctx.tx.$executeRaw`
      INSERT INTO schedule_impact_resolutions (id, change, assignment_ids, cutoff_date,
        impact_token, resolution, counts, publication_id, actor_user_id, correlation_id)
      VALUES (${resolutionId}::uuid, ${[...new Set(s.changes.map((c) => c.change))].join('+')},
              ${[...new Set(s.changes.map((c) => c.assignmentId))]}::uuid[],
              ${first?.date ?? (transfer ? ctx.today : null)}::date, ${s.token},
              ${JSON.stringify({
                ...r,
                impactToken: undefined,
                // Review F5: enough to reconstruct exactly what was resolved.
                changes: s.changes.map((c) => ({
                  assignmentId: c.assignmentId,
                  change: c.change,
                  date: c.date ?? null,
                  toProgramId: c.toProgramId ?? null,
                })),
                cancelled: rewritten.map((d) => d.id),
                successors: [...created, ...createdParts].map((c) => ({
                  from: c.from,
                  to: c.id,
                  published: publishSuccessors.includes(c.id),
                })),
                attributed: parts
                  .map((x, i) => ({ coverage: x.coverageId, to: createdParts[i]?.id ?? null }))
                  .filter((x) => x.coverage !== null),
                providedCoverage: provided.records,
                templates: templates.map((t) => ({ id: t.id, action: t.action })),
                idempotencyKey: ctx.key ?? null,
              })}::jsonb,
              ${JSON.stringify(counts)}::jsonb, ${publicationId}::uuid, ${actor}::uuid,
              ${correlationId})`;
    await this.audit.record(
      {
        action: 'schedule.impact.resolved',
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: actor },
        subject: { type: 'schedule_impact_resolution', id: resolutionId },
        reason: plan.reason,
        details: {
          changes: s.changes.map((c) => c.change),
          assignmentIds: [...new Set(s.changes.map((c) => c.assignmentId))],
          uncovered: r.uncovered?.action ?? null,
          partlyCovered: r.partlyCovered ? r.partlyCovered.uncovered.action : null,
          fullyCovered: r.fullyCovered?.action ?? null,
          providedCoverage: r.providedCoverage?.action ?? null,
          transfer: r.transfer?.action ?? null,
          slotDuties: r.slotDuties?.action ?? null,
          publicationId,
          ...counts,
        },
      },
      ctx.tx,
    );
    return { publicationId };
  }

  /** Batch 3.4B: published duties' requests and coverage whose change is pending. */
  private static async pendingCoverageOf(
    tx: Tx,
    occurrenceIds: readonly string[],
  ): Promise<{ requirementIds: string[]; coverageIds: string[] }> {
    const ids = [...occurrenceIds];
    const reqs = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM coverage_requirements
      WHERE occurrence_id = ANY(${ids}::uuid[]) AND published_revision IS NOT NULL
        AND published_revision <> revision
      ORDER BY id FOR UPDATE`;
    const covs = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM coverage_assignments
      WHERE occurrence_id = ANY(${ids}::uuid[]) AND published_revision IS NOT NULL
        AND published_revision <> revision
      ORDER BY id FOR UPDATE`;
    return { requirementIds: reqs.map((r) => r.id), coverageIds: covs.map((c) => c.id) };
  }

  /**
   * Batch 3.4B (R4.3 S1): the coverage the changed assignments provide. `RELEASE`: CONFIRMED
   * coverage becomes RELEASED (published here, so the covered interval reopens as uncovered;
   * its holder stays released), PROPOSED and DRAFT coverage is cancelled. `REASSIGN_COVERAGE`:
   * the same, plus a new coverage of the same request and interval on the target (PROPOSED for
   * a proposed one, otherwise DRAFT); a replacement of CONFIRMED coverage is confirmed in this
   * publication only when nothing would block or warn and the actor may publish it (P34B-9).
   */
  /**
   * Batch 4.5B-1 (Q1, Q2): every Person, other than the subject, that `apply` may lock, publish
   * duties or coverage for, or move work to: REASSIGN targets (uncovered, slot and partly
   * covered duties), the REASSIGN_COVERAGE target, the substitutes of the affected duties'
   * confirmed coverage (ATTRIBUTE_TO_SUBSTITUTE successors) and the holders of the duties the
   * changed assignment covers. Read before any lock: an assignment's Person never changes.
   */
  private static async resolutionPersons(
    tx: Tx,
    s: ImpactState,
    r: ScheduleResolution,
  ): Promise<string[]> {
    const assignments = new Set<string>();
    for (const a of [r.uncovered, r.slotDuties, r.partlyCovered?.uncovered]) {
      if (a?.action === 'REASSIGN') assignments.add(a.toAssignmentId);
    }
    if (r.providedCoverage?.action === 'REASSIGN_COVERAGE') {
      assignments.add(r.providedCoverage.toAssignmentId);
    }
    for (const c of s.provided) assignments.add(c.holder_assignment_id);
    for (const d of s.duties) assignments.add(d.assignment_id);
    return [
      ...new Set([
        ...(await personsOfAssignments(tx, assignments)),
        ...s.confirmed.map((c) => c.substitute_person_id),
        ...s.provided.map((c) => c.substitute_person_id),
        // The holders and every substitute of the affected and covered duties: the attendance
        // hook re-derives their days when the published facts change (superset, Q1).
        ...(await occurrencePersons(tx, [
          ...s.duties.map((d) => d.id),
          ...s.provided.map((c) => c.occurrence_id),
        ])),
      ]),
    ];
  }

  /**
   * Batch 4.5B-1 (AT61, Q9): informational. The distinct evidence-or-projection-bearing
   * Person-days that resolving this change would send for recomputation: the changed
   * assignment's own days (its date or context change), and those of every holder and
   * substitute of the affected and covered duties as published now. Counted, never listed;
   * outside the impact token; read without locks (a preview).
   */
  private static async attendanceDaysAffected(
    reader: Pick<Tx, '$queryRaw'>,
    change: ImpactChange,
    s: ImpactState,
  ): Promise<number> {
    const a = (
      await reader.$queryRaw<
        { person_id: string; start_date: Date; end_date: Date | null; status: string }[]
      >`SELECT person_id, start_date, end_date, status::text AS status FROM assignments
        WHERE id = ${change.assignmentId}::uuid`
    )[0];
    if (!a) return 0;
    const before = {
      start: fromDbDate(a.start_date),
      end: a.end_date ? fromDbDate(a.end_date) : null,
      status: a.status,
    };
    const date = change.date ?? before.start;
    const ranges =
      change.change === 'END'
        ? assignmentChangeRanges(before, { ...before, end: date })
        : change.change === 'START_LATER'
          ? assignmentChangeRanges(before, { ...before, start: date })
          : change.change === 'CANCEL'
            ? assignmentChangeRanges(before, { ...before, status: 'CANCELLED' })
            : assignmentChangeRanges(before, before, date);
    const occurrences = [
      ...new Set([...s.duties.map((d) => d.id), ...s.provided.map((c) => c.occurrence_id)]),
    ];
    const days = [
      ...(await personEpbDays(reader, a.person_id, ranges)),
      ...(await epbDaysOfSpans(
        reader,
        spansOf(occurrences, await publishedFacts(reader, occurrences)),
      )),
    ];
    return new Set(days.map((d) => `${d.personId}|${d.date}`)).size;
  }

  private async applyProvided(
    ctx: ImpactContext,
    s: ImpactState,
    r: ScheduleResolution,
    note: string,
  ): Promise<{
    publish: string[];
    released: number;
    reassigned: number;
    confirmed: number;
    records: { from: string; to: string | null }[];
  }> {
    const empty = { publish: [], released: 0, reassigned: 0, confirmed: 0, records: [] };
    if (s.provided.length === 0 || !r.providedCoverage) return empty;
    const actor = ctx.auth.user.id;
    const ids = s.provided.map((c) => c.id);
    await ctx.tx
      .$queryRaw`SELECT id FROM coverage_assignments WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    const confirmedIds = s.provided.filter((c) => c.status === 'CONFIRMED').map((c) => c.id);
    const openIds = s.provided
      .filter((c) => c.status === 'PROPOSED' || c.status === 'DRAFT')
      .map((c) => c.id);
    if (confirmedIds.length > 0) {
      await ctx.tx.$executeRaw`
        UPDATE coverage_assignments SET status = 'RELEASED', released_reason_category = 'UNAVAILABLE',
          revision = revision + 1, version = version + 1, updated_by_id = ${actor}::uuid,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ANY(${confirmedIds}::uuid[])`;
      await CoverageService.coverageRevision(ctx.tx, actor, confirmedIds, 'RELEASED', note);
    }
    if (openIds.length > 0) {
      await ctx.tx.$executeRaw`
        UPDATE coverage_assignments SET status = 'CANCELLED', revision = revision + 1,
          version = version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
        WHERE id = ANY(${openIds}::uuid[])`;
      await CoverageService.coverageRevision(ctx.tx, actor, openIds, 'CANCELLED', note);
    }
    // Everything provided that was published (now released, or already a pending release).
    const publish = s.provided.filter((c) => c.published_revision !== null).map((c) => c.id);
    const records: { from: string; to: string | null }[] = [];
    let confirmed = 0;
    if (r.providedCoverage.action === 'REASSIGN_COVERAGE') {
      const target = r.providedCoverage.toAssignmentId;
      const sub = (await substituteFacts(ctx.tx, [target])).get(target);
      if (!sub) throw new AccessRefusal('NOT_FOUND', 'No assignment with this ID.');
      // Batch 4.5B-1 (Q2): the target was locked by `apply` before any duty or coverage row;
      // this transaction already holds it, so the NOWAIT backstop is granted at once.
      await lockLatePersonsNowait(ctx.tx, [sub.personId]);
      const toConfirm: string[] = [];
      for (const c of s.provided) {
        if (c.status !== 'PROPOSED' && c.status !== 'DRAFT' && c.status !== 'CONFIRMED') {
          records.push({ from: c.id, to: null });
          continue;
        }
        const status = c.status === 'PROPOSED' ? 'PROPOSED' : 'DRAFT';
        if (status === 'DRAFT') {
          const busy = await ctx.tx.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM (
              SELECT 1 FROM coverage_assignments z
              WHERE z.substitute_assignment_id = ${target}::uuid AND z.status IN ('DRAFT', 'CONFIRMED')
                AND tstzrange(z.start_at, z.end_at, '[)') && tstzrange(${c.start_at}::timestamptz, ${c.end_at}::timestamptz, '[)')
              UNION ALL
              SELECT 1 FROM shift_occurrences y
              WHERE y.assignment_id = ${target}::uuid AND y.status <> 'CANCELLED'
                AND tstzrange(y.start_at, y.end_at, '[)') && tstzrange(${c.start_at}::timestamptz, ${c.end_at}::timestamptz, '[)')) x`;
          if (Number(busy[0]?.n ?? 0n) > 0) {
            throw new AccessRefusal(
              'CONFLICT',
              'The coverage target is already busy at one of the covered times. Nothing was changed.',
            );
          }
        }
        const id = uuid7();
        await ctx.tx.$executeRaw`
          INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
            holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
            pay_arrangement, status, created_by_id, updated_by_id)
          SELECT ${id}::uuid, c.requirement_id, c.occurrence_id, c.program_id, c.holder_person_id,
                 ${target}::uuid, ${sub.personId}::uuid, c.start_at, c.end_at, c.pay_arrangement,
                 ${status}::coverage_assignment_status, ${actor}::uuid, ${actor}::uuid
          FROM coverage_assignments c WHERE c.id = ${c.id}::uuid`;
        await CoverageService.coverageRevision(ctx.tx, actor, [id], 'CREATED', note);
        records.push({ from: c.id, to: id });
        if (c.status === 'CONFIRMED') toConfirm.push(id);
      }
      // P34B-9: confirm the replacements now only if nothing would block or warn.
      if (toConfirm.length > 0) {
        const cov = await coverageFor(ctx.tx, actor, nonSelf(ctx.grants), [
          'schedules.publish',
        ] as const);
        const pub = cov['schedules.publish'];
        // Review L1: as for successors, an organization-managed slot duty needs an
        // organization-wide publisher. Batch 4.5B-1 (PB8): organization-managed in its working
        // OR published management (no slot is published here; neither an unpublished promotion
        // nor an unpublished demotion loosens the restriction).
        const progs = await ctx.tx.$queryRaw<
          { id: string; program_id: string; org_slot: boolean }[]
        >`
          SELECT c.id, c.program_id,
                 (o.slot_id IS NOT NULL
                  AND ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'), { failClosed: true })}) AS org_slot
          FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
          WHERE c.id = ANY(${toConfirm}::uuid[])`;
        const allowed = progs
          .filter(
            (p) => (pub.org || pub.programs.includes(p.program_id)) && (!p.org_slot || pub.org),
          )
          .map((p) => p.id);
        if (allowed.length > 0) {
          const active = await enforcementActive(ctx.tx);
          const held = new Set<string>();
          for (const a of await assessCoverageItems(ctx.tx, allowed, active)) {
            if (a.assessment.refusals.length > 0 || a.assessment.warnings.length > 0) {
              held.add(a.coverageId);
            }
          }
          const overlap = await publicationOverlapCheck(ctx.tx, allowed, allowed, {
            includeCoverage: true,
          });
          for (const id of [...overlap.unauthorized, ...overlap.differentLocations]) held.add(id);
          for (const id of allowed) {
            if (!held.has(id)) {
              publish.push(id);
              confirmed += 1;
            }
          }
        }
      }
    }
    return {
      publish,
      released: confirmedIds.length,
      reassigned: records.filter((x) => x.to !== null).length,
      confirmed,
      records,
    };
  }

  /**
   * Batch 3.4B (R4.3): successor duties for PARTS of duties (a confirmed coverage's interval on
   * the substitute's assignment, or an uncovered piece on a REASSIGN target). Origin
   * `SUCCESSION`, `succeeds_occurrence_id` → original; the local date and times are those of the
   * part's instants; slot duties keep their slot (the succession stays in the slot). A published
   * original's part copies its published location and label.
   */
  private async insertPartSuccessors(
    tx: Tx,
    parts: readonly Part[],
    actor: string,
    note: string,
    correlationId: string | null,
  ): Promise<{ id: string; from: string; publish: boolean }[]> {
    if (parts.length === 0) return [];
    const tz = await this.timeZone(tx);
    const out = parts.map((x) => ({
      id: uuid7(),
      from: x.duty.id,
      to: x.toAssignmentId,
      start: x.start,
      end: x.end,
      publish: x.duty.published_revision !== null && x.duty.published_live,
    }));
    await tx.$executeRaw`
      WITH input AS (
        SELECT * FROM unnest(${out.map((o) => o.id)}::uuid[], ${out.map((o) => o.from)}::uuid[],
                             ${out.map((o) => o.to)}::uuid[], ${out.map((o) => o.start)}::timestamptz[],
                             ${out.map((o) => o.end)}::timestamptz[], ${out.map((o) => o.publish)}::boolean[])
          AS i(id, from_id, to_id, s, e, from_published)
      ), src AS (
        SELECT i.id, i.to_id, i.s, i.e, o.id AS original, o.slot_id, o.program_id AS from_program,
               (CASE WHEN i.from_published THEN p.work_location_id ELSE o.work_location_id END) AS work_location_id,
               (CASE WHEN i.from_published THEN p.label ELSE o.label END) AS label,
               (i.s AT TIME ZONE ${tz}) AS ls, (i.e AT TIME ZONE ${tz}) AS le
        FROM input i JOIN shift_occurrences o ON o.id = i.from_id
        LEFT JOIN shift_occurrence_revisions p
          ON i.from_published AND p.occurrence_id = o.id AND p.revision = o.published_revision
      ), inserted AS (
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          work_location_id, slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
          local_end_time, end_day_offset, start_at, end_at, dst_flags, label, self_prepared,
          created_by_id, updated_by_id, updated_at)
        SELECT s.id, a.id, a.person_id, a.program_id, a.position_id,
               CASE WHEN a.program_id = s.from_program THEN s.work_location_id END,
               s.slot_id, s.original, 'SUCCESSION', s.ls::date, s.ls::time, s.le::time,
               (s.le::date - s.ls::date)::smallint, s.s, s.e, ARRAY[]::text[], s.label, false,
               ${actor}::uuid, ${actor}::uuid, CURRENT_TIMESTAMP
        FROM src s JOIN assignments a ON a.id = s.to_id
        RETURNING *
      )
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, work_location_id, template_id, slot_id, succeeds_occurrence_id,
        origin, local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
        dst_flags, label, detached, status, self_prepared, change_reason, reason_note,
        actor_user_id, correlation_id)
      SELECT n.id, n.revision, n.assignment_id, n.person_id, n.program_id, n.position_id,
             n.work_location_id, n.template_id, n.slot_id, n.succeeds_occurrence_id, n.origin,
             n.local_date, n.local_start_time, n.local_end_time, n.end_day_offset, n.start_at,
             n.end_at, n.dst_flags, n.label, n.detached, n.status, n.self_prepared,
             'ASSIGNMENT_IMPACT', ${note}, ${actor}::uuid, ${correlationId}
      FROM inserted n`;
    return out.map((o) => ({ id: o.id, from: o.from, publish: o.publish }));
  }

  /**
   * Successor duties (origin `SUCCESSION`, `succeeds_occurrence_id` → original), inserted as
   * revision-1 drafts with the target assignment's person, program and position. A published
   * original's successor copies its PUBLISHED revision and is published with it; a draft's
   * successor copies the working values and stays a draft.
   */
  private async insertSuccessors(
    tx: Tx,
    successors: { duty: DutyRow; toAssignmentId: string; keepSlot: boolean }[],
    actor: string,
    note: string,
    correlationId: string | null,
  ): Promise<{ id: string; from: string; publish: boolean }[]> {
    if (successors.length === 0) return [];
    const out = successors.map((x) => ({
      id: uuid7(),
      from: x.duty.id,
      to: x.toAssignmentId,
      keepSlot: x.keepSlot,
      publish: x.duty.published_revision !== null && x.duty.published_live,
    }));
    await tx.$executeRaw`
      WITH input AS (
        SELECT * FROM unnest(${out.map((o) => o.id)}::uuid[], ${out.map((o) => o.from)}::uuid[],
                             ${out.map((o) => o.to)}::uuid[], ${out.map((o) => o.keepSlot)}::boolean[],
                             ${out.map((o) => o.publish)}::boolean[])
          AS i(id, from_id, to_id, keep_slot, from_published)
      ), src AS (
        SELECT i.id, i.to_id, i.keep_slot, o.id AS original, o.slot_id,
               coalesce(p.work_location_id, o.work_location_id) AS work_location_id,
               coalesce(p.local_date, o.local_date) AS local_date,
               coalesce(p.local_start_time, o.local_start_time) AS local_start_time,
               coalesce(p.local_end_time, o.local_end_time) AS local_end_time,
               coalesce(p.end_day_offset, o.end_day_offset) AS end_day_offset,
               coalesce(p.start_at, o.start_at) AS start_at, coalesce(p.end_at, o.end_at) AS end_at,
               coalesce(p.dst_flags, o.dst_flags) AS dst_flags, coalesce(p.label, o.label) AS label
        FROM input i JOIN shift_occurrences o ON o.id = i.from_id
        LEFT JOIN shift_occurrence_revisions p
          ON i.from_published AND p.occurrence_id = o.id AND p.revision = o.published_revision
      ), inserted AS (
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          work_location_id, slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
          local_end_time, end_day_offset, start_at, end_at, dst_flags, label, self_prepared,
          created_by_id, updated_by_id, updated_at)
        SELECT s.id, a.id, a.person_id, a.program_id, a.position_id,
               CASE WHEN a.program_id = (SELECT program_id FROM shift_occurrences WHERE id = s.original)
                    THEN s.work_location_id END,
               CASE WHEN s.keep_slot THEN s.slot_id END, s.original, 'SUCCESSION', s.local_date,
               s.local_start_time, s.local_end_time, s.end_day_offset, s.start_at, s.end_at,
               s.dst_flags, s.label, false, ${actor}::uuid, ${actor}::uuid, CURRENT_TIMESTAMP
        FROM src s JOIN assignments a ON a.id = s.to_id
        RETURNING *
      )
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, work_location_id, template_id, slot_id, succeeds_occurrence_id,
        origin, local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
        dst_flags, label, detached, status, self_prepared, change_reason, reason_note,
        actor_user_id, correlation_id)
      SELECT n.id, n.revision, n.assignment_id, n.person_id, n.program_id, n.position_id,
             n.work_location_id, n.template_id, n.slot_id, n.succeeds_occurrence_id, n.origin,
             n.local_date, n.local_start_time, n.local_end_time, n.end_day_offset, n.start_at,
             n.end_at, n.dst_flags, n.label, n.detached, n.status, n.self_prepared,
             'ASSIGNMENT_IMPACT', ${note}, ${actor}::uuid, ${correlationId}
      FROM inserted n`;
    return out.map((o) => ({ id: o.id, from: o.from, publish: o.publish }));
  }

  /**
   * Successors that may be published with the resolution (owner acceptance of P32-10): those
   * of published originals, and only when the actor holds schedules.publish covering the
   * successor's program (organization scope for organization-managed slots). Age protection,
   * scope and self-involvement were already checked for the target (canResolve, R6).
   *
   * Batch 3.3 (R4.7, S9): a successor that would be published into an overlap with another
   * assignment of its Person stays a draft when the overlap is unauthorized, or authorized at
   * two different work locations (that warning needs a publisher's acknowledgement). The
   * successors' Persons are locked first, serializing authorization approval and revocation.
   */
  private async publishableSuccessors(
    ctx: { tx: Tx; auth: AuthContext; grants: readonly EffectiveGrant[] },
    created: { id: string; publish: boolean }[],
    originals: readonly string[],
  ): Promise<string[]> {
    return (await this.successorPublication(ctx, created, originals)).allowed;
  }

  /**
   * {@link publishableSuccessors} with the reason each held successor stays a draft (Batch
   * 3.8C, D-2: the move preview shows them). The decision itself is unchanged.
   */
  private async successorPublication(
    ctx: { tx: Tx; auth: AuthContext; grants: readonly EffectiveGrant[] },
    created: { id: string; publish: boolean }[],
    originals: readonly string[],
  ): Promise<{
    allowed: string[];
    held: Map<string, MoveHeldReason[]>;
    /** D-5: the other sides of the overlaps behind OVERLAP_* held reasons (internal ids). */
    overlapCounterparts: readonly OverlapCounterpart[];
  }> {
    const held = new Map<string, MoveHeldReason[]>();
    const hold = (id: string, reason: MoveHeldReason) => {
      const list = held.get(id) ?? [];
      if (!list.includes(reason)) list.push(reason);
      held.set(id, list);
    };
    for (const c of created) if (!c.publish) hold(c.id, 'ORIGINAL_UNPUBLISHED');
    const candidates = created.filter((c) => c.publish).map((c) => c.id);
    if (candidates.length === 0) return { allowed: [], held, overlapCounterparts: [] };
    const cov = await coverageFor(ctx.tx, ctx.auth.user.id, nonSelf(ctx.grants), [
      'schedules.publish',
    ] as const);
    const publish = cov['schedules.publish'];
    // Batch 4.5B-1 (PB8, PB9): a successor is published without its slot, so its slot's published
    // management stays in force; an organization-managed working OR published management needs
    // an organization-wide publisher, and so does a slot without a valid published revision
    // (the original was published, so its slot must be: fail closed).
    const rows =
      !publish.org && publish.programs.length === 0
        ? []
        : await ctx.tx.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM shift_occurrences o
      WHERE o.id = ANY(${candidates}::uuid[])
        AND (${publish.org} OR o.program_id = ANY(${[...publish.programs]}::uuid[]))
        AND (o.slot_id IS NULL OR ${publish.org}
             OR NOT ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'), { requirePublished: true })})`;
    const ok = new Set(rows.map((r) => r.id));
    for (const id of candidates) if (!ok.has(id)) hold(id, 'NO_PUBLISH_PERMISSION');
    const allowed = candidates.filter((id) => ok.has(id));
    if (allowed.length === 0) return { allowed: [], held, overlapCounterparts: [] };
    // Batch 4.5B-1 (Q2): the successors' Persons were locked before any duty or coverage row
    // (`apply`, `executeMove`); held here, they are granted at once. A Person discovered only
    // now is never waited for while the duties are held: the request is refused for a retry.
    await lockLatePersonsNowait(
      ctx.tx,
      (
        await ctx.tx.$queryRaw<{ person_id: string }[]>`
          SELECT DISTINCT person_id FROM shift_occurrences WHERE id = ANY(${allowed}::uuid[])`
      ).map((r) => r.person_id),
    );
    const overlap = await publicationOverlapCheck(ctx.tx, [...originals, ...allowed], allowed, {
      includeCoverage: true,
      counterparts: true,
    });
    for (const id of overlap.unauthorized) hold(id, 'OVERLAP_UNAUTHORIZED');
    for (const id of overlap.differentLocations) hold(id, 'OVERLAP_DIFFERENT_LOCATIONS');
    // Batch 3.4A (R3, S35): a successor whose holder fails a blocking requirement, or has an
    // eligibility warning nobody can acknowledge here, stays a draft for a publisher.
    const eligibility = eligibilityOutcome(
      await evaluateDuties(ctx.tx, allowed),
      await enforcementActive(ctx.tx),
    );
    for (const p of eligibility.problems) hold(p.subjectId, 'ELIGIBILITY_BLOCKING');
    for (const w of eligibility.warnings)
      for (const id of w.subjectIds) hold(id, 'ELIGIBILITY_WARNING');
    return {
      allowed: allowed.filter((id) => !held.has(id)),
      held,
      overlapCounterparts: overlap.counterparts ?? [],
    };
  }

  /**
   * Batch 3.4A (R4.7 step 5, R3): a REASSIGN target whose holder fails a blocking (or
   * unclassified) requirement on the duty's dates is refused (`422 NOT_ELIGIBLE`) once
   * enforcement is active; nothing is written. Other successors (attribution, moves) are kept
   * and, if ineligible, stay drafts (above).
   */
  private static async assertReassignEligible(
    tx: Tx,
    successors: { duty: { assignment_id: string }; toAssignmentId: string }[],
    created: { id: string }[],
  ): Promise<void> {
    const reassigned = successors
      .map((x, i) => (x.toAssignmentId !== x.duty.assignment_id ? created[i]?.id : undefined))
      .filter((id): id is string => id !== undefined);
    if (reassigned.length === 0 || !(await enforcementActive(tx))) return;
    const evaluated = await evaluateDuties(tx, reassigned);
    const outcome = eligibilityOutcome(evaluated, true);
    if (outcome.problems.length === 0) return;
    const failing = new Set(outcome.problems.map((p) => p.subjectId));
    throw new AccessRefusal(
      'NOT_ELIGIBLE',
      'The reassignment target does not meet a mandatory eligibility requirement on the duty dates. Nothing was changed.',
      undefined,
      {
        schedule: {
          eligibilityFindings: evaluated
            .filter((d) => failing.has(d.occurrenceId))
            .flatMap((d) => findingsOf(d, false))
            .filter((f) => f.outcome === 'UNMET' && f.enforcement !== 'ADVISORY'),
        },
      },
    );
  }

  /**
   * Batch 3.8C correction P38C-T1: a template's copy when its materialized future duties are
   * moved by the resolution. The copy starts after the last materialized date (those dates exist
   * as moved, started or cancelled duties); with nothing left, there is no copy and the action
   * becomes END or CANCEL. The recurrence and wall times are unchanged. Pure.
   */
  static afterMovedDuties(t: TemplateRow): TemplateRow {
    if (t.copy_from === null || t.materialized_through === null) return t;
    const after = addDays(fromDbDate(t.materialized_through), 1);
    const from = after > t.copy_from ? after : t.copy_from;
    if (t.copy_until !== null && t.copy_until < from) {
      return {
        ...t,
        action: t.action === 'END_AND_COPY' ? 'END' : 'CANCEL',
        copy_from: null,
        copy_until: null,
      };
    }
    return { ...t, copy_from: from };
  }

  /** T: end at the cut-off, or cancel; on a transfer, copy as a DRAFT into the new program. */
  private async applyTemplates(
    ctx: ImpactContext,
    templates: TemplateRow[],
    actor: string,
    note: string,
  ): Promise<void> {
    if (templates.length === 0) return;
    await ctx.tx.$queryRaw`
      SELECT id FROM schedule_templates WHERE id = ANY(${templates.map((t) => t.id)}::uuid[])
      ORDER BY id FOR UPDATE`;
    for (const t of templates) {
      const ending = t.action === 'END' || t.action === 'END_AND_COPY';
      if (ending) {
        await ctx.tx.$executeRaw`
          UPDATE schedule_templates SET
            status = (CASE WHEN status = 'DRAFT' THEN 'DRAFT' ELSE 'ENDED' END)::schedule_template_status,
            end_date = ${t.cut}::date,
            materialized_through = CASE WHEN materialized_through > ${t.cut}::date
                                        THEN ${t.cut}::date ELSE materialized_through END,
            revision = revision + 1, version = version + 1, updated_by_id = ${actor}::uuid,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ${t.id}::uuid`;
      } else {
        await ctx.tx.$executeRaw`
          UPDATE schedule_templates SET status = 'CANCELLED', revision = revision + 1,
            version = version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
          WHERE id = ${t.id}::uuid`;
      }
      await this.templateRevision(ctx.tx, t.id, ending ? 'EDITED' : 'CANCELLED', note, actor);
      if (
        (t.action === 'END_AND_COPY' || t.action === 'CANCEL_AND_COPY') &&
        t.copy_from !== null &&
        (t.copy_until === null || t.copy_until >= t.copy_from)
      ) {
        // A DRAFT copy for the remaining period, in the assignment's (new) program.
        const copyId = uuid7();
        const rows = await ctx.tx.$queryRaw<{ id: string }[]>`
          INSERT INTO schedule_templates (id, assignment_id, person_id, program_id, label,
            work_location_id, weekdays, interval_weeks, anchor_date, start_date, end_date,
            local_start_time, local_end_time, end_day_offset, status, self_prepared,
            created_by_id, updated_by_id, updated_at)
          SELECT ${copyId}::uuid, t.assignment_id, t.person_id, a.program_id, t.label,
                 CASE WHEN a.program_id = t.program_id THEN t.work_location_id END, t.weekdays,
                 t.interval_weeks, t.anchor_date, ${t.copy_from}::date, ${t.copy_until}::date,
                 t.local_start_time, t.local_end_time, t.end_day_offset, 'DRAFT', false,
                 ${actor}::uuid, ${actor}::uuid, CURRENT_TIMESTAMP
          FROM schedule_templates t JOIN assignments a ON a.id = t.assignment_id
          WHERE t.id = ${t.id}::uuid
          RETURNING id`;
        if (rows.length > 0) await this.templateRevision(ctx.tx, copyId, 'CREATED', note, actor);
      }
    }
  }

  private async templateRevision(
    tx: Tx,
    id: string,
    reason: 'EDITED' | 'CANCELLED' | 'CREATED',
    note: string,
    actor: string,
    provenance: Readonly<Record<string, string | null>> = {},
  ): Promise<void> {
    const t = await tx.scheduleTemplate.findUniqueOrThrow({ where: { id } });
    await tx.scheduleTemplateRevision.create({
      data: {
        templateId: t.id,
        revision: t.revision,
        snapshot: {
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
          // Batch 3.8C (P38C-1): move provenance, append-only.
          ...provenance,
        },
        changeReason: reason === 'EDITED' ? 'ASSIGNMENT_IMPACT' : reason,
        reasonNote: note,
        actorUserId: actor,
        correlationId: getRequestContext()?.correlationId ?? null,
      },
    });
  }

  // -------------------------------------------------------------------------
  // GET /assignments/:id/schedule-impact (R4.2)
  // -------------------------------------------------------------------------

  async preview(
    auth: AuthContext,
    assignmentId: string,
    q: ScheduleImpactQuery,
  ): Promise<ScheduleImpactPreview> {
    const grants = await this.authz.grantsFor(auth);
    const now = this.clock.now();
    const today = localDate(now, await this.timeZone(this.prisma));
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM assignments WHERE id = ${assignmentId}::uuid`;
    // Counts need assignments.manage covering the assignment; anything else is a 404.
    if (
      rows.length === 0 ||
      !(await this.authz.grantsCover(nonSelf(grants), auth, 'assignments.manage', {
        type: 'assignment',
        assignmentId,
        asOf: today,
      }))
    ) {
      throw new AppException('NOT_FOUND', { detail: 'No assignment with this ID.' });
    }
    // Review M2: the same visibility as the Phase 2 routes (workforce.read and age protection):
    // a hidden assignment, e.g. a minor's without read_minors, is a 404 here too.
    const wf = await coverageFor(this.prisma, auth.user.id, nonSelf(grants), [
      'workforce.read',
      'workforce.read_minors',
    ] as const);
    const seen = await this.prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT ${assignmentVisibleSql(wf['workforce.read'], wf['workforce.read_minors'], 'a', today)} AS ok
      FROM assignments a WHERE a.id = ${assignmentId}::uuid`;
    if (seen[0]?.ok !== true) {
      throw new AppException('NOT_FOUND', { detail: 'No assignment with this ID.' });
    }
    const change: ImpactChange = {
      assignmentId,
      change: q.change,
      ...(q.date ? { date: q.date } : {}),
      ...(q.toProgramId ? { toProgramId: q.toProgramId } : {}),
    };
    const s = await this.compute(this.prisma, [change]);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const ids = s.duties.map((d) => d.id);
    const working = new Set(
      ids.length === 0
        ? []
        : (
            await this.prisma.$queryRaw<{ id: string }[]>`
              SELECT o.id FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
              WHERE o.id = ANY(${ids}::uuid[])
                AND ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')}`
          ).map((r) => r.id),
    );
    const visible = await this.prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT ${scheduleVisibleSql(acc, 'a', today)} AS ok FROM assignments a
      WHERE a.id = ${assignmentId}::uuid`;
    const detailed = visible[0]?.ok === true;
    const resolvable =
      !WorkforceImpactService.empty(s) &&
      (await this.canResolve(this.prisma, auth, grants, today, s));
    const duty = (d: DutyRow) => ({
      occurrenceId: d.id,
      assignmentId: d.assignment_id,
      programId: d.program_id,
      slotId: d.slot_id,
      localDate: fromDbDate(d.local_date),
      localStartTime: timeFromDb(d.local_start_time),
      localEndTime: timeFromDb(d.local_end_time),
      status: d.status,
      published: d.published_live,
      pendingChange: d.published_revision !== null && d.published_revision !== d.revision,
      started: dutyStarted(d, now),
    });
    const tz = await this.timeZone(this.prisma);
    // Batch 3.4B (S1): coverage the assignment provides, listed only where the caller sees the
    // covered duty (its holder's side is another person's schedule).
    const coveredIds = [...new Set(s.provided.map((c) => c.occurrence_id))];
    const seenCovered = new Set(
      coveredIds.length === 0
        ? []
        : (
            await this.prisma.$queryRaw<{ id: string }[]>`
              SELECT o.id FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
              WHERE o.id = ANY(${coveredIds}::uuid[])
                AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')}`
          ).map((r) => r.id),
    );
    const providedItem = (c: CoverageItem) => ({
      occurrenceId: c.occurrence_id,
      assignmentId: c.substitute_assignment_id,
      programId: c.program_id,
      slotId: c.slot_id,
      localDate: fromDbDate(c.local_date),
      localStartTime: localTimeOf(c.start_at, tz),
      localEndTime: localTimeOf(c.end_at, tz),
      status: c.published_status === 'CONFIRMED' ? ('PUBLISHED' as const) : ('DRAFT' as const),
      published: c.published_status === 'CONFIRMED',
      pendingChange: c.published_revision !== null && c.published_revision !== c.revision,
      started: c.start_at <= now,
      coverageId: c.id,
    });
    const inCategory = (k: DutyCategory) => (d: DutyRow) =>
      working.has(d.id) && (s.categories.get(d.id) ?? 'H1') === k;
    // Batch 3.5 (R5.2, P35-11): the people the resolution will certainly notify (the affected
    // published duties' Person, the substitutes of their published coverage, and the
    // assignment's Person for coverage it provides) who cannot see the notice. A REASSIGN
    // target is only known when the resolution is sent, which checks again exactly.
    let undeliverable: ScheduleImpactPreview['undeliverable'] = { count: 0, people: [] };
    if (detailed) {
      const publishedDuties = s.duties.filter((d) => d.published_live).map((d) => d.id);
      const substitutes =
        publishedDuties.length === 0
          ? []
          : await this.prisma.$queryRaw<{ person_id: string }[]>`
              SELECT DISTINCT substitute_person_id AS person_id FROM coverage_assignments
              WHERE occurrence_id = ANY(${publishedDuties}::uuid[])
                AND published_status = 'CONFIRMED'`;
      const recipients = [
        ...s.duties.filter((d) => d.published_live).map((d) => d.person_id),
        ...substitutes.map((r) => r.person_id),
        ...s.provided
          .filter((c) => c.published_status === 'CONFIRMED')
          .map((c) => c.substitute_person_id),
      ];
      undeliverable = await undeliverableView(
        this.authz,
        this.prisma,
        auth,
        grants,
        today,
        await undeliverableOf(this.prisma, recipients),
      );
    }
    return {
      assignmentId,
      change: q.change,
      date: q.date ?? null,
      toProgramId: q.toProgramId ?? null,
      impactToken: resolvable ? s.token : null,
      detailed,
      counts: {
        uncovered: detailed
          ? s.duties.filter((d) => (s.categories.get(d.id) ?? 'H1') === 'H1').length
          : 0,
        started: detailed ? s.started.length + s.startedCoverage : 0,
        slotDuties: detailed ? s.duties.filter((d) => d.slot_id !== null).length : 0,
        templates: detailed ? s.templates.length + s.unresolvableTemplates : 0,
        partlyCovered: detailed
          ? s.duties.filter((d) => s.categories.get(d.id) === 'H2').length
          : 0,
        fullyCovered: detailed ? s.duties.filter((d) => s.categories.get(d.id) === 'H3').length : 0,
        providedCoverage: detailed ? s.provided.length : 0,
        attendanceDaysAffected: detailed
          ? await WorkforceImpactService.attendanceDaysAffected(this.prisma, change, s)
          : 0,
      },
      categories: {
        H1: detailed ? s.duties.filter(inCategory('H1')).map(duty) : [],
        H2: detailed ? s.duties.filter(inCategory('H2')).map(duty) : [],
        H3: detailed ? s.duties.filter(inCategory('H3')).map(duty) : [],
        S1: detailed
          ? s.provided.filter((c) => seenCovered.has(c.occurrence_id)).map(providedItem)
          : [],
        T: detailed
          ? s.templates.map((t) => ({
              templateId: t.id,
              assignmentId: t.assignment_id,
              status: t.status,
              startDate: fromDbDate(t.start_date),
              endDate: t.end_date ? fromDbDate(t.end_date) : null,
              action: t.action ?? 'END',
            }))
          : [],
      },
      blockedByStartedDuties:
        detailed && (s.started.length > 0 || s.startedCoverage > 0 || s.cancelBlocked),
      undeliverable,
    };
  }

  // -------------------------------------------------------------------------
  // Move future duties (S16 helper; Batch 3.8C, D-2: preview, token, templates)
  // -------------------------------------------------------------------------

  /** HMAC of a move's outcome (Batch 3.8C, D-2; BATCH-3.8C-NOTES §0.5): stale = mismatch. */
  private moveToken(auth: AuthContext, o: MoveOutcome): string {
    const successorOf = new Map(o.successors.map((c) => [c.from, c.id]));
    const payload = JSON.stringify({
      u: auth.user.id,
      a: [o.from.id, o.from.version, o.to.id, o.to.version],
      f: [o.fromDate, o.cutoff],
      d: o.duties.map((d) => [d.id, d.version, d.revision, d.published_revision]),
      n: o.notMoved.map((n) => n.id),
      b: o.blockers.map((b) => [b.code, b.occurrenceIds]),
      t: o.templates.map((t) => [t.id, t.version, t.action, t.endDate, t.successor, t.notCarried]),
      p: o.duties.map((d) => {
        const id = successorOf.get(d.id) ?? '';
        return [d.id, o.publishedSuccessors.has(id) ? 'P' : 'D', o.held.get(id) ?? []];
      }),
      e: [
        o.enforcement,
        o.findings.map((x) => [x.occurrenceId, x.requirementId, x.enforcement, x.outcome]),
      ],
      r: [...o.undeliverable.entries()].sort(),
    });
    return `mp1.${createHmac('sha256', this.moveKey).update(payload).digest('base64url')}`;
  }

  /**
   * Locks and authorizes a move (review I2: the Phase 2 lock order, Person first, then the
   * assignment rows): `schedules.manage` working access to both assignments, the same Person,
   * an ACTIVE target, and never the caller's own duties (R6). Shared by the preview and the move.
   */
  private async authorizeMove(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    assignmentId: string,
    toAssignmentId: string,
    today: string,
  ): Promise<{ from: MoveAssignment; to: MoveAssignment }> {
    const acc = await scheduleAccess(tx, auth, grants);
    await tx.$queryRaw`
      SELECT id FROM persons WHERE id = (SELECT person_id FROM assignments
                                        WHERE id = ${assignmentId}::uuid) FOR UPDATE`;
    const rows = await tx.$queryRaw<
      (MoveAssignment & { status: string; working: boolean; visible: boolean })[]
    >`
      SELECT a.id, a.person_id, a.program_id, a.status::text AS status, a.version,
             a.start_date, a.end_date,
             ${scheduleWorkingSql(acc, 'a', today)} AS working,
             ${scheduleVisibleSql(acc, 'a', today)} AS visible
      FROM assignments a WHERE a.id IN (${assignmentId}::uuid, ${toAssignmentId}::uuid)
      ORDER BY a.id FOR UPDATE`;
    const from = rows.find((r) => r.id === assignmentId);
    const to = rows.find((r) => r.id === toAssignmentId);
    if (!from || (!from.working && !from.visible)) {
      throw new AccessRefusal('NOT_FOUND', 'No assignment with this ID.');
    }
    if (!from.working || !to?.working) {
      throw new AccessRefusal('FORBIDDEN', 'You cannot change these schedules.', {
        action: 'access.denied',
        subject: { type: 'assignment', id: assignmentId },
        details: { required: ['schedules.manage'], where: 'schedule:move_future' },
      });
    }
    if (to.person_id !== from.person_id || to.id === from.id) {
      throw new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [
          {
            location: 'body',
            path: 'toAssignmentId',
            code: 'custom',
            message: 'must be another assignment of the same person',
          },
        ],
      });
    }
    if (to.status !== 'ACTIVE') {
      throw new AccessRefusal('CONFLICT', 'The target assignment is not active.');
    }
    const self = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM users WHERE id = ${auth.user.id}::uuid
        AND person_id = ${from.person_id}::uuid`;
    if (Number(self[0]?.n ?? 0n) > 0) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot move your own duties. Ask another manager.',
        {
          action: 'access.denied',
          subject: { type: 'assignment', id: assignmentId },
          details: { required: ['schedules.manage'], where: 'schedule:own_move' },
        },
      );
    }
    return { from, to };
  }

  /**
   * The move itself, after {@link authorizeMove}, in the caller's transaction. Plans the duties,
   * blockers and templates; when nothing blocks, writes everything (cancel and recreate the
   * duties, end or cancel the templates and create their DRAFT successors, publish). The
   * preview runs this and rolls back; the move runs it and compares the token before commit.
   */
  private async executeMove(
    ctx: { tx: Tx; auth: AuthContext; grants: readonly EffectiveGrant[]; today: string },
    a: { from: MoveAssignment; to: MoveAssignment },
    fromDate: string,
    reason: string,
    now: Date,
  ): Promise<MoveOutcome> {
    const { tx, auth } = ctx;
    const actor = auth.user.id;
    const cutoff = fromDate > ctx.today ? addDays(fromDate, -1) : ctx.today;
    const toStart = fromDbDate(a.to.start_date);
    const toEnd = a.to.end_date ? fromDbDate(a.to.end_date) : null;
    // Batch 4.4 (review F1): Persons with live presence confirmations of the duties that may
    // move are locked before the duties. Batch 4.5B-1 (Q1, Q2): with every holder and
    // substitute of those duties (the moving Person; coverage is a blocker, P34B-8, so normally
    // nobody else), so no Person is ever locked after the duties.
    const movable = (
      await tx.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM shift_occurrences o
        WHERE o.assignment_id = ${a.from.id}::uuid AND o.status <> 'CANCELLED'
          AND o.local_date >= ${fromDate}::date
          AND least(o.start_at, coalesce(o.published_start_at, o.start_at)) > ${now}::timestamptz`
    ).map((r) => r.id);
    await lockPresencePersons(tx, {
      occurrenceIds: movable,
      personIds: await occurrencePersons(tx, movable),
    });
    const duties = await tx.$queryRaw<
      (DutyRow & { label: string | null; end_day_offset: number })[]
    >`
      SELECT o.id, o.assignment_id, o.person_id, o.program_id, o.slot_id, o.template_id,
             o.local_date, o.local_start_time, o.local_end_time, o.start_at, o.end_at,
             o.published_start_at, o.published_end_at, NULL::text AS slot_management,
             o.status::text AS status, o.revision, o.published_revision,
             o.published_live, o.version, true AS dates, o.label, o.end_day_offset
      FROM shift_occurrences o
      WHERE o.assignment_id = ${a.from.id}::uuid AND o.status <> 'CANCELLED'
        AND o.local_date >= ${fromDate}::date
        AND least(o.start_at, coalesce(o.published_start_at, o.start_at)) > ${now}::timestamptz
      ORDER BY o.id FOR UPDATE`;
    const notMoved = await tx.$queryRaw<{ id: string; local_date: Date }[]>`
      SELECT o.id, o.local_date FROM shift_occurrences o
      WHERE o.assignment_id = ${a.from.id}::uuid AND o.status <> 'CANCELLED'
        AND o.local_date >= ${fromDate}::date
        AND least(o.start_at, coalesce(o.published_start_at, o.start_at)) <= ${now}::timestamptz
      ORDER BY o.local_date, o.id`;
    const blockers: MoveOutcome['blockers'] = [];
    const slot = duties.filter((d) => d.slot_id !== null).map((d) => d.id);
    if (slot.length > 0) blockers.push({ code: 'SLOT_DUTY', occurrenceIds: slot });
    // Batch 3.4B (P34B-8): duties with live coverage requests are not moved (that would
    // silently drop their coverage); withdraw or release the coverage first.
    const covered = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT occurrence_id AS id FROM coverage_requirements
      WHERE occurrence_id = ANY(${duties.map((d) => d.id)}::uuid[])
        AND (release_state IN ('EXPLORING', 'RELEASED') OR published_release_state = 'RELEASED')
      ORDER BY 1`;
    if (covered.length > 0) {
      blockers.push({ code: 'COVERAGE_REQUEST', occurrenceIds: covered.map((r) => r.id) });
    }
    // P38C-4: a successor must lie within the destination (I6); say so instead of failing.
    const outside = duties
      .filter((d) => {
        const date = fromDbDate(d.local_date);
        return date < toStart || (toEnd !== null && date > toEnd);
      })
      .map((d) => d.id);
    if (outside.length > 0) blockers.push({ code: 'OUTSIDE_DESTINATION', occurrenceIds: outside });
    const templates = await this.planMoveTemplates(tx, a.from.id, cutoff, toStart, toEnd, a);
    const outcome: MoveOutcome = {
      from: a.from,
      to: a.to,
      fromDate,
      cutoff,
      duties,
      notMoved: notMoved.map((n) => ({ id: n.id, localDate: fromDbDate(n.local_date) })),
      blockers,
      templates,
      successors: [],
      templateSuccessors: [],
      publishedOriginals: [],
      publishedSuccessors: new Set(),
      held: new Map(),
      overlapCounterparts: [],
      findings: [],
      enforcement: await enforcementActive(tx),
      undeliverable: new Map(),
      publicationId: null,
      attendanceDays: 0,
    };
    if (blockers.length > 0) return outcome;

    const ids = duties.map((d) => d.id);
    const note = redactFreeText(reason).slice(0, 500);
    const correlationId = getRequestContext()?.correlationId ?? null;
    if (ids.length > 0) {
      await tx.$executeRaw`
        WITH u AS (
          UPDATE shift_occurrences o SET status = 'CANCELLED',
            work_location_id = CASE WHEN p.revision IS NULL THEN o.work_location_id ELSE p.work_location_id END,
            local_start_time = coalesce(p.local_start_time, o.local_start_time),
            local_end_time = coalesce(p.local_end_time, o.local_end_time),
            end_day_offset = coalesce(p.end_day_offset, o.end_day_offset),
            start_at = coalesce(p.start_at, o.start_at),
            end_at = coalesce(p.end_at, o.end_at),
            dst_flags = coalesce(p.dst_flags, o.dst_flags),
            label = CASE WHEN p.revision IS NULL THEN o.label ELSE p.label END,
            detached = o.detached OR o.template_id IS NOT NULL,
            revision = o.revision + 1, version = o.version + 1, self_prepared = false,
            updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
          FROM shift_occurrences x
          LEFT JOIN shift_occurrence_revisions p
            ON p.occurrence_id = x.id AND p.revision = x.published_revision
               AND x.published_live
          WHERE x.id = o.id AND o.id = ANY(${ids}::uuid[]) RETURNING o.*)
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
          person_id, program_id, position_id, work_location_id, template_id, slot_id,
          succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, label, detached, status,
          self_prepared, change_reason, cancellation_category, reason_note,
          actor_user_id, correlation_id)
        SELECT u.id, u.revision, u.assignment_id, u.person_id, u.program_id,
               u.position_id, u.work_location_id, u.template_id, u.slot_id,
               u.succeeds_occurrence_id, u.origin, u.local_date, u.local_start_time,
               u.local_end_time, u.end_day_offset, u.start_at, u.end_at, u.dst_flags,
               u.label, u.detached, u.status, u.self_prepared, 'ASSIGNMENT_IMPACT',
               'SCHEDULE_CHANGE', ${note}, ${actor}::uuid, ${correlationId}
        FROM u`;
    }
    outcome.successors = await this.insertSuccessors(
      tx,
      duties.map((d) => ({ duty: d, toAssignmentId: a.to.id, keepSlot: false })),
      actor,
      note,
      correlationId,
    );
    outcome.templateSuccessors = await this.moveTemplates(tx, templates, a.to.id, actor, note);
    outcome.publishedOriginals = duties
      .filter((d) => d.published_revision !== null)
      .map((d) => d.id);
    const decided = await this.successorPublication(
      ctx,
      outcome.successors,
      outcome.publishedOriginals,
    );
    outcome.publishedSuccessors = new Set(decided.allowed);
    outcome.held = decided.held;
    outcome.overlapCounterparts = decided.overlapCounterparts;
    const toPublish = [...outcome.publishedOriginals, ...decided.allowed];
    if (toPublish.length > 0) {
      const written = await writePublication(tx, {
        kind: 'IMPACT_RESOLUTION',
        programId: null,
        from: null,
        to: null,
        occurrenceIds: toPublish,
        slotIds: [],
        actorUserId: actor,
      });
      outcome.publicationId = written.id;
      outcome.undeliverable = written.undeliverable;
      outcome.attendanceDays = written.attendanceDaysRequested;
    }
    // The successors' findings on the destination (shown even before activation, like the
    // publication preview), reported against the duty that is moved.
    const originalOf = new Map(outcome.successors.map((c) => [c.id, c.from]));
    outcome.findings = (
      await evaluateDuties(
        tx,
        outcome.successors.map((c) => c.id),
      )
    )
      .flatMap((d) => findingsOf(d, true))
      .map((f) => ({
        ...f,
        occurrenceId: f.occurrenceId ? (originalOf.get(f.occurrenceId) ?? null) : null,
      }))
      .sort((x, y) =>
        `${x.occurrenceId}:${x.requirementId}` < `${y.occurrenceId}:${y.requirementId}` ? -1 : 1,
      );
    return outcome;
  }

  /**
   * The source templates whose dates reach past the cut-off, and what happens to each
   * (BATCH-3.8C-NOTES R2–R6): END at the cut-off (an active one becomes ENDED; a draft stays a
   * draft) or CANCEL when it starts after it; and a DRAFT successor on the destination for
   * what remains after the last materialized date, within the destination's dates.
   */
  private async planMoveTemplates(
    tx: Tx,
    assignmentId: string,
    cutoff: string,
    toStart: string,
    toEnd: string | null,
    a: { from: MoveAssignment; to: MoveAssignment },
  ): Promise<MoveTemplatePlan[]> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        label: string | null;
        status: 'DRAFT' | 'ACTIVE';
        weekdays: number[];
        interval_weeks: number;
        local_start_time: Date;
        local_end_time: Date;
        end_day_offset: number;
        start_date: Date;
        end_date: Date | null;
        materialized_through: Date | null;
        version: number;
        program_id: string;
        work_location_id: string | null;
      }[]
    >`
      SELECT t.id, t.label, t.status::text AS status, t.weekdays, t.interval_weeks,
             t.local_start_time, t.local_end_time, t.end_day_offset, t.start_date, t.end_date,
             t.materialized_through, t.version, t.program_id, t.work_location_id
      FROM schedule_templates t
      WHERE t.assignment_id = ${assignmentId}::uuid AND t.status IN ('DRAFT', 'ACTIVE')
        AND (t.end_date IS NULL OR t.end_date > ${cutoff}::date)
      ORDER BY t.id FOR UPDATE`;
    const later = (x: string, y: string) => (x > y ? x : y);
    return rows.map((t) => {
      const start = fromDbDate(t.start_date);
      const end = t.end_date ? fromDbDate(t.end_date) : null;
      const mt = t.materialized_through ? fromDbDate(t.materialized_through) : null;
      // R2: dates up to the last materialized one already exist as duties (they move as
      // successors); the successor template covers only what was never materialized.
      const first = later(later(start, addDays(cutoff, 1)), mt !== null ? addDays(mt, 1) : start);
      const notCarried: MoveTemplatePlan['notCarried'] = [];
      let successor: MoveTemplatePlan['successor'] = null;
      if (end === null || first <= end) {
        let sFrom = first;
        let sTo = end;
        if (sFrom < toStart) {
          const until = end !== null && end < addDays(toStart, -1) ? end : addDays(toStart, -1);
          notCarried.push({ from: sFrom, to: until, reason: 'BEFORE_DESTINATION_START' });
          sFrom = toStart;
        }
        if (toEnd !== null && (sTo === null || sTo > toEnd)) {
          const after = later(addDays(toEnd, 1), sFrom);
          if (sTo === null || after <= sTo) {
            notCarried.push({ from: after, to: sTo, reason: 'AFTER_DESTINATION_END' });
          }
          sTo = toEnd;
        }
        if (sTo === null || sFrom <= sTo) {
          successor = {
            startDate: sFrom,
            endDate: sTo,
            workLocationCarried: a.to.program_id === t.program_id && t.work_location_id !== null,
          };
        }
      }
      return {
        id: t.id,
        label: t.label,
        status: t.status,
        weekdays: [...t.weekdays],
        intervalWeeks: t.interval_weeks,
        localStartTime: timeFromDb(t.local_start_time),
        localEndTime: timeFromDb(t.local_end_time),
        endDayOffset: t.end_day_offset,
        version: t.version,
        action: start > cutoff ? ('CANCEL' as const) : ('END' as const),
        endDate: start > cutoff ? null : cutoff,
        successor,
        notCarried,
      };
    });
  }

  /**
   * Writes the template plan (rows already locked by {@link planMoveTemplates}): ends or
   * cancels each source template as `applyTemplates` does, and creates its DRAFT successor on
   * the destination assignment, in the destination's program. Provenance (P38C-1) is written to
   * both templates' revision snapshots. Nothing is activated or materialized.
   */
  private async moveTemplates(
    tx: Tx,
    plans: readonly MoveTemplatePlan[],
    toAssignmentId: string,
    actor: string,
    note: string,
  ): Promise<{ from: string; to: string | null }[]> {
    const out: { from: string; to: string | null }[] = [];
    for (const t of plans) {
      const copyId = t.successor ? uuid7() : null;
      if (t.action === 'END') {
        await tx.$executeRaw`
          UPDATE schedule_templates SET
            status = (CASE WHEN status = 'DRAFT' THEN 'DRAFT' ELSE 'ENDED' END)::schedule_template_status,
            end_date = ${t.endDate}::date,
            materialized_through = CASE WHEN materialized_through > ${t.endDate}::date
                                        THEN ${t.endDate}::date ELSE materialized_through END,
            revision = revision + 1, version = version + 1, updated_by_id = ${actor}::uuid,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ${t.id}::uuid`;
      } else {
        await tx.$executeRaw`
          UPDATE schedule_templates SET status = 'CANCELLED', revision = revision + 1,
            version = version + 1, updated_by_id = ${actor}::uuid, updated_at = CURRENT_TIMESTAMP
          WHERE id = ${t.id}::uuid`;
      }
      await this.templateRevision(
        tx,
        t.id,
        t.action === 'END' ? 'EDITED' : 'CANCELLED',
        note,
        actor,
        {
          movedToTemplateId: copyId,
        },
      );
      if (t.successor && copyId) {
        await tx.$executeRaw`
          INSERT INTO schedule_templates (id, assignment_id, person_id, program_id, label,
            work_location_id, weekdays, interval_weeks, anchor_date, start_date, end_date,
            local_start_time, local_end_time, end_day_offset, status, self_prepared,
            created_by_id, updated_by_id, updated_at)
          SELECT ${copyId}::uuid, a.id, a.person_id, a.program_id, t.label,
                 CASE WHEN a.program_id = t.program_id THEN t.work_location_id END, t.weekdays,
                 t.interval_weeks, t.anchor_date, ${t.successor.startDate}::date,
                 ${t.successor.endDate}::date, t.local_start_time, t.local_end_time,
                 t.end_day_offset, 'DRAFT', false, ${actor}::uuid, ${actor}::uuid, CURRENT_TIMESTAMP
          FROM schedule_templates t, assignments a
          WHERE t.id = ${t.id}::uuid AND a.id = ${toAssignmentId}::uuid`;
        await this.templateRevision(tx, copyId, 'CREATED', note, actor, {
          copiedFromTemplateId: t.id,
        });
      }
      out.push({ from: t.id, to: copyId });
    }
    return out;
  }

  /**
   * `GET /schedules/assignments/:id/move-future-duties/preview` (Batch 3.8C, D-2). Runs the
   * move itself in a transaction under the same locks and checks, and always rolls it back
   * (P38C-5): its findings are those of the move. Authorization and audit of refusals are the
   * move's own. The token is issued only when nothing blocks the move.
   */
  async previewMoveFutureDuties(
    auth: AuthContext,
    assignmentId: string,
    q: MoveFutureDutiesPreviewQuery,
  ): Promise<MoveFutureDutiesPreview> {
    try {
      await mapScheduleDatabaseErrors(
        this.mutations.run(
          auth,
          [],
          async (tx, grants) => {
            const now = this.clock.now();
            const today = localDate(now, await this.timeZone(tx));
            const a = await this.authorizeMove(
              tx,
              auth,
              grants,
              assignmentId,
              q.toAssignmentId,
              today,
            );
            const ctx = { tx, auth, grants, today };
            const o = await this.executeMove(ctx, a, q.fromDate, 'Move preview', now);
            // Security review L1: run the deferred (commit-time) checks now, so a move that would
            // fail at commit is refused here too, instead of receiving a token.
            await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
            const undeliverable =
              o.undeliverable.size > 0
                ? await undeliverableView(this.authz, tx, auth, grants, today, o.undeliverable)
                : { count: 0, people: [] };
            // D-5 (P33-14): read under the preview's own state, before it is rolled back.
            const busy = await this.moveBusyTally(tx, auth, grants, today, o);
            throw new MovePreviewRollback(this.previewOf(auth, o, undeliverable), busy);
          },
          { lock: 'exclusive', transaction: { maxWait: 10_000, timeout: 60_000 } },
        ),
      );
    } catch (error) {
      if (!(error instanceof MovePreviewRollback)) throw error;
      // D-5 (P33-14): one read-audit event when the preview's held reasons disclose busy time
      // from a duty or coverage the caller cannot read. Written after the rollback (the preview
      // changes nothing) and before the response is released: fail closed.
      await recordBusyDisclosure(this.audit, auth, 'move_preview', error.busy, {
        assignmentId,
        toAssignmentId: q.toAssignmentId,
      });
      return error.preview;
    }
    throw new Error('the move preview must roll back');
  }

  /**
   * D-5 (P33-14): the busy time a move preview discloses. A moved duty's `OVERLAP_UNAUTHORIZED`
   * or `OVERLAP_DIFFERENT_LOCATIONS` held reason says that the Person is busy at that time in
   * another assignment; each overlap behind it with a duty or coverage the caller cannot read
   * (`schedules.read` over its assignment with its frozen program, and age protection) is one
   * disclosed busy interval. Held reasons are shown only when the move can be made.
   */
  private async moveBusyTally(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    today: string,
    o: MoveOutcome,
  ): Promise<BusyTally> {
    const tally = new BusyTally();
    if (o.blockers.length > 0 || o.overlapCounterparts.length === 0) return tally;
    const acc = await scheduleAccess(tx, auth, grants);
    const hidden = await hiddenCommitments(tx, acc, today, o.overlapCounterparts);
    const pairs = new Set(
      o.overlapCounterparts.filter((c) => hidden.has(c.id)).map((c) => `${c.subject}|${c.id}`),
    );
    tally.add(o.from.person_id, pairs.size);
    return tally;
  }

  private previewOf(
    auth: AuthContext,
    o: MoveOutcome,
    undeliverable: { count: number; people: { personId: string; displayName: string }[] },
  ): MoveFutureDutiesPreview {
    const successorOf = new Map(o.successors.map((c) => [c.from, c.id]));
    const canMove = o.blockers.length === 0;
    return {
      assignmentId: o.from.id,
      version: o.from.version,
      toAssignmentId: o.to.id,
      fromDate: o.fromDate,
      templateCutoff: o.cutoff,
      canMove,
      blockers: o.blockers,
      duties: [...o.duties]
        .sort((x, y) => x.start_at.getTime() - y.start_at.getTime() || (x.id < y.id ? -1 : 1))
        .map((d) => {
          const id = successorOf.get(d.id) ?? '';
          return {
            occurrenceId: d.id,
            localDate: fromDbDate(d.local_date),
            localStartTime: timeFromDb(d.local_start_time),
            localEndTime: timeFromDb(d.local_end_time),
            endDayOffset: d.end_day_offset,
            label: d.label,
            published: d.published_revision !== null && d.published_live,
            outcome: o.publishedSuccessors.has(id) ? ('PUBLISHED' as const) : ('DRAFT' as const),
            heldReasons: canMove ? [...(o.held.get(id) ?? [])] : [],
          };
        }),
      notMoved: o.notMoved.map((n) => ({
        occurrenceId: n.id,
        localDate: n.localDate,
        reason: 'STARTED' as const,
      })),
      templates: o.templates.map((t) => ({
        templateId: t.id,
        label: t.label,
        status: t.status,
        weekdays: t.weekdays,
        intervalWeeks: t.intervalWeeks,
        localStartTime: t.localStartTime,
        localEndTime: t.localEndTime,
        endDayOffset: t.endDayOffset,
        action: t.action,
        endDate: t.endDate,
        successor: t.successor,
        notCarried: t.notCarried,
      })),
      eligibilityEnforcement: o.enforcement ? 'ACTIVE' : 'NOT_ACTIVE',
      eligibility: o.findings,
      undeliverable,
      acknowledgementsRequired: undeliverable.count > 0 ? ['UNDELIVERABLE_RECIPIENTS'] : [],
      attendanceDaysAffected: o.attendanceDays,
      previewToken: canMove ? this.moveToken(auth, o) : null,
    };
  }

  /**
   * Moves the unstarted duties of an assignment from `fromDate` on to another ACTIVE
   * assignment of the SAME Person (e.g. after a position change): each is cancelled and
   * recreated as a `SUCCESSION` successor; published ones are published at once (P35-11).
   * Batch 3.8C (D-2): the source's templates are ended or cancelled at the cut-off and get DRAFT
   * successors on the destination; the move is refused (`409 MOVE_PREVIEW_STALE`, nothing
   * changed) unless its outcome is exactly the previewed one. Slot duties change holders through
   * the timetable (refused here). Exclusive access lock (C7).
   */
  async moveFutureDuties(
    auth: AuthContext,
    assignmentId: string,
    input: MoveFutureDutiesRequest,
    key: string | null,
  ): Promise<IdempotentResult<MoveFutureDutiesResponse>> {
    if (key === null) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'An Idempotency-Key header (a UUID) is required to move duties.',
      });
    }
    return mapScheduleDatabaseErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const now = this.clock.now();
          const today = localDate(now, await this.timeZone(tx));
          const a = await this.authorizeMove(
            tx,
            auth,
            grants,
            assignmentId,
            input.toAssignmentId,
            today,
          );
          return this.idempotency.run(
            tx,
            {
              actorUserId: auth.user.id,
              key,
              scope: `POST /schedules/assignments/${assignmentId}/move-future-duties`,
              body: input,
            },
            (stored) => stored as MoveFutureDutiesResponse,
            async () => {
              // After the replay check (review I2): a replay returns the stored result, and a
              // consumed token is never checked again.
              if (a.from.version !== input.version) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'The record was changed by someone else. Reload it and try again.',
                );
              }
              const ctx = { tx, auth, grants, today };
              const o = await this.executeMove(ctx, a, input.fromDate, input.reason, now);
              const codes = new Set(o.blockers.map((b) => b.code));
              if (codes.has('SLOT_DUTY')) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'Some duties belong to responsibility slots. Change their holders through the timetable.',
                );
              }
              if (codes.has('COVERAGE_REQUEST')) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'Some duties have coverage requests. Withdraw or release that coverage before moving them.',
                );
              }
              if (codes.has('OUTSIDE_DESTINATION')) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'Some duties fall outside the dates of the destination assignment. Nothing was changed.',
                );
              }
              // D-2: the outcome, computed under the locks, must be exactly the previewed one.
              if (!this.sameToken(input.previewToken, this.moveToken(auth, o))) {
                throw new AccessRefusal(
                  'MOVE_PREVIEW_STALE',
                  'The duties, templates or publication outcome changed since the preview. Nothing was changed. Review the new preview and confirm again.',
                );
              }
              // Batch 3.5 (R5.2, P35-11): see requireUndeliverableAcknowledged.
              await this.requireUndeliverableAcknowledged(
                ctx,
                o.undeliverable,
                input.acknowledgeWarnings ?? [],
              );
              const moved = o.duties.map((d, i) => ({
                from: d.id,
                to: o.successors[i]?.id as string,
              }));
              await this.audit.record(
                {
                  action: 'schedule.duties.moved',
                  outcome: 'SUCCESS',
                  actor: { type: 'USER', userId: auth.user.id },
                  subject: { type: 'assignment', id: assignmentId },
                  reason: input.reason,
                  details: {
                    toAssignmentId: input.toAssignmentId,
                    fromDate: input.fromDate,
                    moved: moved.length,
                    publicationId: o.publicationId,
                    // P38C-1: template provenance.
                    templates: o.templateSuccessors,
                    held: moved.filter((m) => !o.publishedSuccessors.has(m.to)).length,
                  },
                },
                tx,
              );
              return {
                status: 200,
                body: { moved, templates: o.templateSuccessors, publicationId: o.publicationId },
              };
            },
          );
        },
        { lock: 'exclusive', transaction: { maxWait: 10_000, timeout: 60_000 } },
      ),
    );
  }
}

/** Batch 3.8C (D-2): rolls the preview's transaction back, carrying its result out. */
class MovePreviewRollback extends Error {
  constructor(
    readonly preview: MoveFutureDutiesPreview,
    /** D-5: the busy time the preview discloses (audited after the rollback). */
    readonly busy: BusyTally,
  ) {
    super('move preview rolled back');
    this.name = 'MovePreviewRollback';
  }
}
