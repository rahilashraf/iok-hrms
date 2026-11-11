import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  ImpactAction,
  MoveFutureDutiesRequest,
  MoveFutureDutiesResponse,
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
import { PrismaService } from '../prisma/prisma.service.js';
import { assignmentVisibleSql, coverageFor, nonSelf } from '../workforce/scope-coverage.js';
import {
  eligibilityOutcome,
  enforcementActive,
  evaluateDuties,
  findingsOf,
} from './eligibility.js';
import { publicationOverlapCheck } from './overlap-detection.js';
import { writePublication } from './publication-writer.js';
import { scheduleAccess, scheduleVisibleSql, scheduleWorkingSql } from './scheduling-access.js';
import { mapScheduleDatabaseErrors, timeFromDb } from './scheduling.service.js';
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
  /** Published start, if published (a change has started if either start has passed). */
  published_start_at: Date | null;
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

type TemplateAction = 'END' | 'CANCEL' | 'END_AND_COPY' | 'CANCEL_AND_COPY';

interface TemplateRow {
  id: string;
  assignment_id: string;
  status: 'DRAFT' | 'ACTIVE' | 'ENDED' | 'CANCELLED';
  start_date: Date;
  end_date: Date | null;
  version: number;
  action: TemplateAction | null;
  /** END / START_LATER cut, or the transfer's program. */
  cut: string | null;
  to_program_id: string | null;
  /** For *_AND_COPY: the DRAFT copy's first and last day (review H3: all changes combined). */
  copy_from: string | null;
  copy_until: string | null;
}

/** The impact of a set of changes, computed under the caller's locks (or unlocked, preview). */
interface ImpactState {
  readonly changes: readonly ImpactChange[];
  readonly duties: DutyRow[];
  /** Affected duties that have started (END, START_LATER, CANCEL: refused, owner decision ST). */
  readonly started: DutyRow[];
  /** S37: a CANCEL with a published (or started) duty is refused; END it instead. */
  readonly cancelBlocked: boolean;
  readonly templates: TemplateRow[];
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
  }

  // -------------------------------------------------------------------------
  // Computing the impact
  // -------------------------------------------------------------------------

  private async compute(reader: Reader, changes: readonly ImpactChange[]): Promise<ImpactState> {
    const now = this.clock.now();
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
    for (const c of changes) {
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
               o.local_date, o.local_start_time, o.local_end_time, o.start_at,
               o.published_start_at, s.management::text AS slot_management,
               o.status::text AS status, o.revision, o.published_revision, o.published_live,
               o.version
        FROM shift_occurrences o LEFT JOIN responsibility_slots s ON s.id = o.slot_id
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
               t.version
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
    return {
      changes,
      duties: all,
      started,
      cancelBlocked,
      templates: tList,
      unresolvableTemplates,
      token: this.token(changes, all, tList),
    };
  }

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  /** HMAC of the change and every affected item's id and version (R4.2): stale = mismatch. */
  private token(changes: readonly ImpactChange[], duties: DutyRow[], templates: TemplateRow[]) {
    const payload = JSON.stringify({
      c: [...changes]
        .map((c) => [c.assignmentId, c.change, c.date ?? null, c.toProgramId ?? null])
        .sort(),
      d: duties.map((d) => `${d.id}:${d.version}`),
      t: templates.map((t) => `${t.id}:${t.version}`),
    });
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }

  private sameToken(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  }

  private static empty(s: ImpactState): boolean {
    return s.duties.length === 0 && s.templates.length === 0 && s.unresolvableTemplates === 0;
  }

  private static summary(s: ImpactState): ScheduleImpact {
    const dates = s.duties.map((d) => fromDbDate(d.local_date)).sort();
    return {
      change: s.changes[0]?.change ?? 'END',
      occurrences: s.duties.length,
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
    const s = await this.compute(ctx.tx, changes);
    if (WorkforceImpactService.empty(s)) return null;
    const detailed = await this.detailed(ctx, s);
    if (s.started.length > 0 || s.cancelBlocked) {
      throw new AccessRefusal(
        'ASSIGNMENT_HAS_STARTED_DUTIES',
        s.cancelBlocked
          ? 'This assignment has published or started duties, so it was not entered in error. End it instead.'
          : detailed
            ? `${s.started.length} duty(ies) after the cut-off have already started and cannot be changed. Choose a later date.`
            : 'Duties after the cut-off have already started and cannot be changed. Choose a later date.',
        undefined,
        detailed
          ? {
              schedule: {
                scheduleImpact: {
                  ...WorkforceImpactService.summary(s),
                  startedOccurrences: s.started.length,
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
    const targets = [r.uncovered, r.slotDuties]
      .filter((a): a is Extract<ImpactAction, { action: 'REASSIGN' }> => a?.action === 'REASSIGN')
      .map((a) => a.toAssignmentId);
    const ids = [...new Set([...s.changes.map((c) => c.assignmentId), ...targets])];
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

  private assertComplete(s: ImpactState, r: ScheduleResolution): void {
    const live = s.duties.filter((d) => d.status !== 'CANCELLED');
    const missing = (path: string, message: string) =>
      new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [{ location: 'body', path: `scheduleResolution.${path}`, code: 'custom', message }],
      });
    const datesDuties = live.filter((d) => d.dates);
    const transferDuties = live.filter((d) => !d.dates);
    if (datesDuties.length > 0 && !r.uncovered) {
      throw missing('uncovered', 'required: choose CANCEL or REASSIGN for the affected duties');
    }
    if (transferDuties.length > 0 && !r.uncovered && !r.transfer) {
      throw missing('transfer', 'required: choose MOVE_WITH_ASSIGNMENT, or uncovered');
    }
    if (r.transfer && !s.changes.some((c) => c.change === 'TRANSFER')) {
      throw missing('transfer', 'only for a program transfer');
    }
    if (
      r.transfer &&
      !r.uncovered &&
      transferDuties.some((d) => d.slot_id !== null) &&
      !r.slotDuties
    ) {
      // Owner decision SL (2026-11-10): a slot belongs to its program.
      throw missing(
        'slotDuties',
        'required: responsibility-slot duties stay in their program; choose CANCEL or REASSIGN',
      );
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
      const affected = s.duties.filter((d) =>
        path === 'slotDuties' ? d.slot_id !== null && !d.dates : true,
      );
      if (affected.some((d) => d.program_id !== t.program_id)) {
        throw invalid('a reassigned duty stays in its program: choose an assignment there');
      }
    }
  }

  /**
   * Applies a prepared plan AFTER the Phase 2 write, in the same transaction (the exclusive
   * access lock held): duty cancellations and successors, template ends and copies, one
   * `IMPACT_RESOLUTION` publication, the resolution record and its audit event.
   */
  async apply(ctx: ImpactContext, plan: ImpactPlan): Promise<{ publicationId: string | null }> {
    const { state: s, resolution: r } = plan;
    const actor = ctx.auth.user.id;
    const note = redactFreeText(plan.reason).slice(0, 500);
    const correlationId = getRequestContext()?.correlationId ?? null;
    const transfer = s.changes.find((c) => c.change === 'TRANSFER');
    // Lock the duties (ascending); the exclusive access lock already excludes other writers.
    const ids = s.duties.map((d) => d.id);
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
    for (const d of s.duties) {
      if (d.status === 'CANCELLED') continue; // a pending cancellation: rewritten below
      const action: ImpactAction | 'MOVE' =
        d.dates || r.uncovered
          ? (r.uncovered as ImpactAction)
          : d.slot_id !== null
            ? (r.slotDuties as ImpactAction)
            : 'MOVE';
      cancelled.push(d);
      if (action === 'MOVE') {
        successors.push({ duty: d, toAssignmentId: d.assignment_id, keepSlot: false });
      } else if (action.action === 'REASSIGN') {
        successors.push({ duty: d, toAssignmentId: action.toAssignmentId, keepSlot: true });
      }
    }
    const rewritten = [...cancelled, ...pendingCancellations];
    if (rewritten.length > 0) {
      const category = CATEGORY[transfer && !rewritten.some((d) => d.dates) ? 'TRANSFER' : 'END'];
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
               'ASSIGNMENT_IMPACT', ${category}::schedule_cancellation_category, ${note},
               ${actor}::uuid, ${correlationId}
        FROM u`;
    }
    const created = await this.insertSuccessors(ctx.tx, successors, actor, note, correlationId);
    await WorkforceImpactService.assertReassignEligible(ctx.tx, successors, created);
    await this.applyTemplates(ctx, s.templates, actor, note);
    // Publish what employees could see: the published originals (their cancellation) and the
    // successors of published originals. Drafts stay drafts.
    const publishOriginals = s.duties.filter((d) => d.published_revision !== null).map((d) => d.id);
    // Owner acceptance of P32-10 (review F1): the resolution itself publishes only what it
    // must (the cancellations of published duties, which I6 requires). A successor is a new
    // duty, published here only when the actor also holds schedules.publish covering it;
    // otherwise it stays a pending draft for a publisher.
    const publishSuccessors = await this.publishableSuccessors(ctx, created, publishOriginals);
    const toPublish = [...publishOriginals, ...publishSuccessors];
    let publicationId: string | null = null;
    if (toPublish.length > 0) {
      const written = await writePublication(ctx.tx, {
        kind: 'IMPACT_RESOLUTION',
        programId: null,
        from: null,
        to: null,
        occurrenceIds: toPublish,
        slotIds: [],
        actorUserId: actor,
      });
      publicationId = written.id;
    }
    const counts = {
      cancelled: cancelled.length,
      reassigned: successors.filter((x) => x.toAssignmentId !== x.duty.assignment_id).length,
      moved: successors.filter((x) => x.toAssignmentId === x.duty.assignment_id).length,
      pendingCancellationsPublished: pendingCancellations.length,
      successorsPublished: publishSuccessors.length,
      successorsLeftPending: created.length - publishSuccessors.length,
      templatesEnded: s.templates.filter((t) => t.action === 'END' || t.action === 'END_AND_COPY')
        .length,
      templatesCancelled: s.templates.filter(
        (t) => t.action === 'CANCEL' || t.action === 'CANCEL_AND_COPY',
      ).length,
      templatesCopied: s.templates.filter(
        (t) => t.action === 'END_AND_COPY' || t.action === 'CANCEL_AND_COPY',
      ).length,
      published: toPublish.length,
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
                successors: created.map((c) => ({
                  from: c.from,
                  to: c.id,
                  published: publishSuccessors.includes(c.id),
                })),
                templates: s.templates.map((t) => ({ id: t.id, action: t.action })),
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
    const candidates = created.filter((c) => c.publish).map((c) => c.id);
    if (candidates.length === 0) return [];
    const cov = await coverageFor(ctx.tx, ctx.auth.user.id, nonSelf(ctx.grants), [
      'schedules.publish',
    ] as const);
    const publish = cov['schedules.publish'];
    if (!publish.org && publish.programs.length === 0) return [];
    const rows = await ctx.tx.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM shift_occurrences o LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      WHERE o.id = ANY(${candidates}::uuid[])
        AND (${publish.org} OR o.program_id = ANY(${[...publish.programs]}::uuid[]))
        AND (o.slot_id IS NULL OR s.management = 'PROGRAM' OR ${publish.org})`;
    const ok = new Set(rows.map((r) => r.id));
    const allowed = candidates.filter((id) => ok.has(id));
    if (allowed.length === 0) return [];
    await ctx.tx.$queryRaw`
      SELECT id FROM persons WHERE id IN (
        SELECT person_id FROM shift_occurrences WHERE id = ANY(${allowed}::uuid[]))
      ORDER BY id FOR UPDATE`;
    const overlap = await publicationOverlapCheck(ctx.tx, [...originals, ...allowed], allowed);
    const held = new Set([...overlap.unauthorized, ...overlap.differentLocations]);
    // Batch 3.4A (R3, S35): a successor whose holder fails a blocking requirement, or has an
    // eligibility warning nobody can acknowledge here, stays a draft for a publisher.
    const eligibility = eligibilityOutcome(
      await evaluateDuties(ctx.tx, allowed),
      await enforcementActive(ctx.tx),
    );
    for (const p of eligibility.problems) held.add(p.subjectId);
    for (const w of eligibility.warnings) for (const id of w.subjectIds) held.add(id);
    return allowed.filter((id) => !held.has(id));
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
    return {
      assignmentId,
      change: q.change,
      date: q.date ?? null,
      toProgramId: q.toProgramId ?? null,
      impactToken: resolvable ? s.token : null,
      detailed,
      counts: {
        uncovered: detailed ? s.duties.length : 0,
        started: detailed ? s.started.length : 0,
        slotDuties: detailed ? s.duties.filter((d) => d.slot_id !== null).length : 0,
        templates: detailed ? s.templates.length + s.unresolvableTemplates : 0,
      },
      categories: {
        H1: detailed ? s.duties.filter((d) => working.has(d.id)).map(duty) : [],
        H2: [],
        H3: [],
        S1: [],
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
      blockedByStartedDuties: detailed && (s.started.length > 0 || s.cancelBlocked),
    };
  }

  // -------------------------------------------------------------------------
  // POST /schedules/assignments/:id/move-future-duties (S16 helper)
  // -------------------------------------------------------------------------

  /**
   * Moves an assignment's unstarted live duties on or after `fromDate` to another ACTIVE
   * assignment of the SAME Person (e.g. after a position change): each is cancelled and
   * recreated as a `SUCCESSION` successor; published ones are published at once. Slot duties
   * change holders through the timetable (refused here). Exclusive access lock (C7).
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
          const acc = await scheduleAccess(tx, auth, grants);
          // Review I2: the Phase 2 lock order, Person first, then the assignment rows.
          await tx.$queryRaw`
            SELECT id FROM persons WHERE id = (SELECT person_id FROM assignments
                                              WHERE id = ${assignmentId}::uuid) FOR UPDATE`;
          const rows = await tx.$queryRaw<
            {
              id: string;
              person_id: string;
              status: string;
              version: number;
              working: boolean;
              visible: boolean;
            }[]
          >`
            SELECT a.id, a.person_id, a.status::text AS status, a.version,
                   ${scheduleWorkingSql(acc, 'a', today)} AS working,
                   ${scheduleVisibleSql(acc, 'a', today)} AS visible
            FROM assignments a WHERE a.id IN (${assignmentId}::uuid, ${input.toAssignmentId}::uuid)
            ORDER BY a.id FOR UPDATE`;
          const from = rows.find((r) => r.id === assignmentId);
          const to = rows.find((r) => r.id === input.toAssignmentId);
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
            throw new AccessRefusal(
              'VALIDATION_FAILED',
              'The request body is invalid.',
              undefined,
              {
                errors: [
                  {
                    location: 'body',
                    path: 'toAssignmentId',
                    code: 'custom',
                    message: 'must be another assignment of the same person',
                  },
                ],
              },
            );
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
              // After the replay check (review I2): a replay returns the stored result.
              if (from.version !== input.version) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'The record was changed by someone else. Reload it and try again.',
                );
              }
              const duties = await tx.$queryRaw<(DutyRow & { started: boolean })[]>`
                SELECT o.id, o.assignment_id, o.person_id, o.program_id, o.slot_id, o.template_id,
                       o.local_date, o.local_start_time, o.local_end_time, o.start_at,
                       o.published_start_at, NULL::text AS slot_management,
                       o.status::text AS status, o.revision, o.published_revision,
                       o.published_live, o.version, true AS dates
                FROM shift_occurrences o
                WHERE o.assignment_id = ${assignmentId}::uuid AND o.status <> 'CANCELLED'
                  AND o.local_date >= ${input.fromDate}::date
                  AND least(o.start_at, coalesce(o.published_start_at, o.start_at)) > ${now}::timestamptz
                ORDER BY o.id FOR UPDATE`;
              if (duties.some((d) => d.slot_id !== null)) {
                throw new AccessRefusal(
                  'CONFLICT',
                  'Some duties belong to responsibility slots. Change their holders through the timetable.',
                );
              }
              const ids = duties.map((d) => d.id);
              const note = redactFreeText(input.reason).slice(0, 500);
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
                      updated_by_id = ${auth.user.id}::uuid, updated_at = CURRENT_TIMESTAMP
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
                         'SCHEDULE_CHANGE', ${note}, ${auth.user.id}::uuid, ${correlationId}
                  FROM u`;
              }
              const created = await this.insertSuccessors(
                tx,
                duties.map((d) => ({
                  duty: d,
                  toAssignmentId: input.toAssignmentId,
                  keepSlot: false,
                })),
                auth.user.id,
                note,
                correlationId,
              );
              const originals = duties
                .filter((d) => d.published_revision !== null)
                .map((d) => d.id);
              const toPublish = [
                ...originals,
                ...(await this.publishableSuccessors({ tx, auth, grants }, created, originals)),
              ];
              let publicationId: string | null = null;
              if (toPublish.length > 0) {
                publicationId = (
                  await writePublication(tx, {
                    kind: 'IMPACT_RESOLUTION',
                    programId: null,
                    from: null,
                    to: null,
                    occurrenceIds: toPublish,
                    slotIds: [],
                    actorUserId: auth.user.id,
                  })
                ).id;
              }
              const moved = duties.map((d, i) => ({ from: d.id, to: created[i]?.id as string }));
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
                    publicationId,
                  },
                },
                tx,
              );
              return { status: 200, body: { moved, publicationId } };
            },
          );
        },
        { lock: 'exclusive', transaction: { maxWait: 10_000, timeout: 60_000 } },
      ),
    );
  }
}
