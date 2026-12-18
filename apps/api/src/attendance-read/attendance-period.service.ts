import { Injectable } from '@nestjs/common';
import type {
  AttendanceDayList,
  AttendanceDayListItem,
  AttendanceDayListQuery,
  AttendanceDayView,
  AttendancePeriod,
  AttendanceTimesheet,
  AttendanceTimesheetDay,
  AttendanceTimesheetList,
  AttendanceTimesheetListQuery,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { historicalProgramCoveredSql } from '../attendance/assignment-context.js';
import { approvalSettledSql } from '../attendance-review/attendance-approvals.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { linkedPersonId, NOT_LINKED } from '../notifications/self-link.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { addDays } from '../scheduling/wall-time.js';
import {
  assignmentCoveredSql,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  reaches,
  type SqlDate,
} from '../workforce/scope-coverage.js';
import type { PairFacts } from './attendance-day-view.js';
import {
  anyCoveredOnDate,
  assignmentValidOnDateSql,
  loadPairs,
  reliableProgramSql,
} from './attendance-read-access.js';
import {
  buildViewFor,
  coveredPairs,
  DeniedRead,
  forbidden,
  holdsSelfRead,
  isProtectedPerson,
  NOT_FOUND_PERSON,
  notFound,
  readDates,
  resolveReadPerson,
  type Route,
  stillAuthorized,
  timeZone,
  today,
} from './attendance-read.service.js';

type Tx = Prisma.TransactionClient;
const UNAVAILABLE = 'Attendance is temporarily unavailable. Try again later.';

/** What a protected-Person read relied on (T2 revalidates exactly this, never wider). */
interface ProtectedRead {
  readonly personId: string;
  readonly route: Route;
  readonly dates: readonly string[];
  readonly visibility: 'FULL' | 'CLIPPED';
}

interface Reader {
  readonly tz: string;
  readonly today: string;
  readonly grants: readonly EffectiveGrant[];
  readonly linked: string | null;
  readonly read: Coverage;
  readonly minors: Coverage;
}

/**
 * Phase 4.8 A1 (G1): timesheets and the daily list (API-CONTRACTS §6; ARCHITECTURE §11;
 * P4-D23; OPEN-DECISIONS §0ad).
 *
 * **One rule set.** Every day in every response is the Batch 4.5B-2 day view
 * (`buildViewFor`), for the same Person, date, visibility and coverage as
 * `GET /attendance/people/:id/day` would use for this reader, then summarised. Nothing is
 * recomputed or reconstructed, so FULL and CLIPPED disclose exactly what the day view does:
 * CLIPPED never carries Person-level totals, open sessions, a live status, hidden exceptions,
 * other assignments' time or programs the reader does not hold. Sums are of values the listed
 * days show.
 *
 * **Scope.** Historical: coverage is judged on each date (and D±1 for pieces and exceptions),
 * exactly as the day view does (OD-1, OD-2). A CLIPPED timesheet lists only dates on which the
 * reader covers one of the Person's assignments. Lists select Persons with SQL built from the
 * same predicates and then re-check every Person with the day view's gate.
 *
 * **Transactions.** T1 is one REPEATABLE READ, READ ONLY snapshot (plain SELECTs, no locks), as
 * the day view. T2 (age-protected Persons only, including SELF) revalidates T1's exact route
 * for every date it relied on under the shared access-control lock and records
 * `attendance.day.protected_viewed` before anything is released; a failed revalidation is the
 * generic `404` for a single Person and a generic `503` for a list, and a failed audit write a
 * generic `503`.
 */
@Injectable()
export class AttendancePeriodService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------------------
  // One Person's timesheet (`/attendance/people/:id/timesheet`, `/me/attendance/timesheet`)
  // -------------------------------------------------------------------------------------

  async personTimesheet(
    auth: AuthContext,
    requested: string | null,
    period: AttendancePeriod,
  ): Promise<AttendanceTimesheet> {
    const { sheet, read } = await this.t1(auth, async (tx) => {
      const r = await this.reader(tx, auth, false);
      const resolved = await resolveReadPerson(tx, auth, r.grants, r.linked, requested, r.today, {
        self: 'self:attendance_timesheet',
        other: 'attendance.timesheet',
      });
      const kind =
        resolved.kind === 'SELF' ? 'SELF' : resolved.read.org ? 'ORGANIZATION' : 'SCOPED';
      const out = await this.period(
        tx,
        { ...r, read: resolved.read },
        resolved.personId,
        kind,
        period,
      );
      if (out === null) throw notFound();
      return { sheet: out.sheet, read: out.protectedRead };
    });
    if (read) {
      await this.auditProtected(
        auth,
        [read],
        { view: 'attendance_timesheet', from: period.from, to: period.to },
        requested === null ? NOT_LINKED : NOT_FOUND_PERSON,
      );
    }
    return sheet;
  }

  // -------------------------------------------------------------------------------------
  // Program timesheets (`/attendance/timesheets`): PROGRAM or ORGANIZATION
  // -------------------------------------------------------------------------------------

  async programTimesheets(
    auth: AuthContext,
    q: AttendanceTimesheetListQuery,
  ): Promise<AttendanceTimesheetList> {
    const { result, reads } = await this.t1(auth, async (tx) => {
      const r = await this.reader(tx, auth, true);
      // API-CONTRACTS §6: PROGRAM or ORGANIZATION. Supervision alone never lists a program.
      if (!reaches(r.read) || (!r.read.org && r.read.programs.length === 0)) {
        throw new DeniedRead('attendance.timesheets');
      }
      const empty = { from: q.from, to: q.to, period: q.period, items: [], nextCursor: null };
      if (!r.read.org && !r.read.programs.includes(q.programId)) {
        return { result: empty, reads: [] };
      }
      const d = Prisma.sql`gd.d::date`;
      const select = (cursor: string | undefined, n: number) => tx.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM persons p
        WHERE p.status <> 'MERGED'
          AND ${minorOkSql(r.minors, Prisma.sql`p.id`, r.today)}
          AND ${cursor ? Prisma.sql`p.id > ${cursor}::uuid` : Prisma.sql`TRUE`}
          AND EXISTS (
            SELECT 1 FROM assignments a
            CROSS JOIN generate_series(${q.from}::date, ${q.to}::date, interval '1 day') AS gd(d)
            WHERE a.person_id = p.id AND ${assignmentValidOnDateSql('a', d)}
              AND ${reliableProgramSql('a', r.tz, d)} = ${q.programId}::uuid
              AND ${this.programRoute(r, 'a', d)})
        ORDER BY p.id
        LIMIT ${n}`;
      const reads: ProtectedRead[] = [];
      const page = await keysetPage(select, q.cursor, q.limit, async (id) => {
        const out = await this.period(tx, r, id, this.kindFor(r, id), q);
        if (out === null) return null; // defensive: the SQL and the day-view gate disagree
        if (out.protectedRead) reads.push(out.protectedRead);
        return out.sheet;
      });
      return {
        result: { from: q.from, to: q.to, period: q.period, ...page },
        reads,
      };
    });
    if (reads.length > 0) {
      await this.auditProtected(
        auth,
        reads,
        { view: 'attendance_timesheets', from: q.from, to: q.to },
        null,
      );
    }
    return result;
  }

  // -------------------------------------------------------------------------------------
  // Daily list (`/attendance/day`): PROGRAM, ASSIGNED_PEOPLE or ORGANIZATION
  // -------------------------------------------------------------------------------------

  async dayList(auth: AuthContext, q: AttendanceDayListQuery): Promise<AttendanceDayList> {
    const { result, reads } = await this.t1(auth, async (tx) => {
      const r = await this.reader(tx, auth, true);
      if (!reaches(r.read)) throw new DeniedRead('attendance.day_list');
      const empty = { date: q.date, items: [], nextCursor: null };
      // A program filter matches only through ORGANIZATION scope or a PROGRAM grant on it.
      if (q.programId && !r.read.org && !r.read.programs.includes(q.programId)) {
        return { result: empty, reads: [] };
      }
      const covered = q.programId
        ? Prisma.sql`(${reliableProgramSql('a', r.tz, q.date)} = ${q.programId}::uuid
            AND ${this.programRoute(r, 'a', q.date)})`
        : this.anyRoute(r, 'a', q.date);
      const select = (cursor: string | undefined, n: number) => tx.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM persons p
        WHERE p.status <> 'MERGED'
          AND ${minorOkSql(r.minors, Prisma.sql`p.id`, r.today)}
          AND ${cursor ? Prisma.sql`p.id > ${cursor}::uuid` : Prisma.sql`TRUE`}
          AND EXISTS (SELECT 1 FROM assignments a
                      WHERE a.person_id = p.id AND ${assignmentValidOnDateSql('a', q.date)}
                        AND ${covered})
        ORDER BY p.id
        LIMIT ${n}`;
      const reads: ProtectedRead[] = [];
      const page = await keysetPage(select, q.cursor, q.limit, async (id) => {
        const kind = this.kindFor(r, id);
        const pairs = await loadPairs(tx, r.read, id, r.tz, readDates(q.date));
        if (kind === 'SCOPED' && !anyCoveredOnDate(pairs, q.date)) return null;
        const visibility = kind === 'SCOPED' ? 'CLIPPED' : 'FULL';
        const protectedPerson = await isProtectedPerson(tx, id, r.today);
        const view = await buildViewFor(tx, {
          personId: id,
          date: q.date,
          tz: r.tz,
          today: r.today,
          visibility,
          protectedPerson,
          pairs,
          readerPrograms: r.read.programs,
        });
        const item = await listItem(tx, view);
        if (protectedPerson) {
          reads.push({
            personId: id,
            route: routeOf(kind, pairs),
            dates: readDates(q.date),
            visibility,
          });
        }
        return item;
      });
      return { result: { date: q.date, ...page }, reads };
    });
    if (reads.length > 0) {
      await this.auditProtected(auth, reads, { view: 'attendance_day_list', date: q.date }, null);
    }
    return result;
  }

  // -------------------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------------------

  /** T1: one REPEATABLE READ, READ ONLY snapshot; a `DeniedRead` is recorded after it ends. */
  private async t1<T>(auth: AuthContext, body: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          return body(tx);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          // Pages return ≤ 10 timesheets of ≤ 31 days or ≤ 100 day rows; explicit, not the default 5 s.
          maxWait: 10_000,
          timeout: 30_000,
        },
      );
    } catch (e) {
      // A read that outran its bound (P2028) is the generic 503, never a 500.
      if ((e as { code?: unknown }).code === 'P2028') {
        throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
      }
      if (!(e instanceof DeniedRead)) throw e;
      await this.authz.recordDenied(auth, ['attendance.read'], e.resource);
      throw forbidden();
    }
  }

  /** Grants, link and (for lists) non-SELF coverage, from the snapshot. */
  private async reader(tx: Tx, auth: AuthContext, withCoverage: boolean): Promise<Reader> {
    const tz = await timeZone(tx);
    const grants = await this.authz.loadGrants(auth.user.id, tx);
    const linked = await linkedPersonId(tx, auth.user.id);
    const base = { org: false, programs: [] as string[], anchor: null };
    if (!withCoverage) {
      return {
        tz,
        today: localDate(this.clock.now(), tz),
        grants,
        linked,
        read: base,
        minors: base,
      };
    }
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.read',
      'workforce.read_minors',
    ] as const);
    return {
      tz,
      today: localDate(this.clock.now(), tz),
      grants,
      linked,
      read: cov['attendance.read'],
      minors: cov['workforce.read_minors'],
    };
  }

  /** The day view's route for a listed Person (own records: SELF, as the day view decides). */
  private kindFor(r: Reader, personId: string): 'SELF' | 'ORGANIZATION' | 'SCOPED' {
    if (r.linked === personId && holdsSelfRead(r.grants)) return 'SELF';
    return r.read.org ? 'ORGANIZATION' : 'SCOPED';
  }

  /** ORGANIZATION scope, or a historical PROGRAM grant on the date (never supervision). */
  private programRoute(r: Reader, alias: string, date: SqlDate): Prisma.Sql {
    if (r.read.org) return Prisma.sql`TRUE`;
    return historicalProgramCoveredSql(r.read.programs, alias, r.tz, date);
  }

  /** Any route the day view accepts on the date: ORGANIZATION, PROGRAM or supervision. */
  private anyRoute(r: Reader, alias: string, date: string): Prisma.Sql {
    if (r.read.org) return Prisma.sql`TRUE`;
    const supervision =
      r.read.anchor === null
        ? Prisma.sql`FALSE`
        : assignmentCoveredSql({ org: false, programs: [], anchor: r.read.anchor }, alias, date);
    return Prisma.sql`(${this.programRoute(r, alias, date)} OR ${supervision})`;
  }

  /**
   * One Person's period: the day view of every date (FULL) or of every covered date (CLIPPED),
   * summarised. `null` when a CLIPPED reader covers no date of the period.
   */
  private async period(
    tx: Tx,
    r: Reader,
    personId: string,
    kind: 'SELF' | 'ORGANIZATION' | 'SCOPED',
    p: AttendancePeriod,
  ): Promise<{ sheet: AttendanceTimesheet; protectedRead: ProtectedRead | null } | null> {
    const dates = datesOf(p.from, p.to);
    const visibility = kind === 'SCOPED' ? 'CLIPPED' : 'FULL';
    // As the day view: the pairs of D±1 for every date (FULL views also take each assignment's
    // reliable program from them).
    const pairs = await loadPairs(
      tx,
      r.read,
      personId,
      r.tz,
      datesOf(addDays(p.from, -1), addDays(p.to, 1)),
    );
    const listed = kind === 'SCOPED' ? dates.filter((d) => anyCoveredOnDate(pairs, d)) : dates;
    if (listed.length === 0) return null;
    // T2 rechecks every pair of every date the listed days relied on (each listed date ±1).
    const reliedOn = [...new Set(listed.flatMap(readDates))].sort();
    const relied = new Map([...pairs].filter(([k]) => reliedOn.includes(k.slice(-10))));
    const protectedPerson = await isProtectedPerson(tx, personId, r.today);
    const days: AttendanceTimesheetDay[] = [];
    for (const date of listed) {
      const view = await buildViewFor(tx, {
        personId,
        date,
        tz: r.tz,
        today: r.today,
        visibility,
        protectedPerson,
        pairs,
        readerPrograms: r.read.programs,
      });
      days.push(summarizeDay(view));
    }
    return {
      sheet: summarizePeriod(personId, p, visibility, days),
      protectedRead: protectedPerson
        ? { personId, route: routeOf(kind, relied), dates: reliedOn, visibility }
        : null,
    };
  }

  /**
   * T2: under the shared access-control lock, revalidates each protected read's exact route on
   * every date it relied on, then records one `attendance.day.protected_viewed` per Person
   * (actor, subject Person, `{ view, visibility, route, … }`; no totals, programs or devices).
   */
  private async auditProtected(
    auth: AuthContext,
    reads: readonly ProtectedRead[],
    details: Record<string, string>,
    singleRefusal: string | null,
  ): Promise<void> {
    try {
      await this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          for (const read of [...reads].sort((a, b) => a.personId.localeCompare(b.personId))) {
            if (!(await stillAuthorized(tx, auth, grants, read, today(this.clock)))) {
              if (singleRefusal !== null) throw new AccessRefusal('NOT_FOUND', singleRefusal);
              throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
            }
            await this.audit.record(
              {
                action: 'attendance.day.protected_viewed',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'person', id: read.personId },
                details: { ...details, visibility: read.visibility, route: read.route.kind },
              },
              tx,
            );
          }
        },
        { lock: 'shared' },
      );
    } catch (e) {
      if (e instanceof AppException || e instanceof AccessRefusal) throw e;
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
  }
}

function routeOf(
  kind: 'SELF' | 'ORGANIZATION' | 'SCOPED',
  pairs: ReadonlyMap<string, PairFacts>,
): Route {
  return kind === 'SCOPED' ? { kind: 'SCOPED', covered: coveredPairs(pairs) } : { kind };
}

/**
 * One keyset page by Person id. Candidates the per-Person gate drops are skipped and further
 * candidates are read until the page is full, so a page is short only at the end. The cursor is
 * always the last Person returned (never a skipped one).
 */
export async function keysetPage<T>(
  select: (cursor: string | undefined, n: number) => Promise<{ id: string }[]>,
  start: string | undefined,
  limit: number,
  handle: (id: string) => Promise<T | null>,
): Promise<{ items: T[]; nextCursor: string | null }> {
  const items: T[] = [];
  let lastItem: string | null = null;
  let cursor = start;
  for (;;) {
    const ids = await select(cursor, limit + 1);
    for (const { id } of ids) {
      if (items.length === limit) return { items, nextCursor: lastItem };
      const out = await handle(id);
      if (out !== null) {
        items.push(out);
        lastItem = id;
      }
      cursor = id;
    }
    if (ids.length < limit + 1) return { items, nextCursor: null };
  }
}

/** Every date from `from` to `to`, inclusive. */
export function datesOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** One day of a timesheet: what the day view shows, summarised (never more). */
export function summarizeDay(v: AttendanceDayView): AttendanceTimesheetDay {
  return {
    date: v.date,
    derivation: {
      state: v.derivation.state,
      current: v.derivation.current,
      recomputePending: v.derivation.recomputePending,
    },
    totals: v.totals
      ? {
          netUniqueMs: v.totals.netUniqueMs,
          uniqueScheduledMs: v.totals.uniqueScheduledMs,
          physicalMs: v.totals.physicalMs,
          unscheduledMs: v.totals.unscheduledMs,
          presence: v.totals.presence,
        }
      : null,
    coveredSessionMs: v.coveredSessionMs,
    assignments: v.assignments.map((a) => ({
      assignmentId: a.assignmentId,
      programId: a.programId,
      state: a.state,
      attributedMs: a.attributedMs,
      attributedScheduledMs: a.attributedScheduledMs,
      presence: a.presence,
    })),
    exceptions: {
      open: v.exceptions.filter((x) => x.status === 'OPEN').length,
      blocking: v.exceptions.filter((x) => x.status === 'OPEN' && x.severity === 'BLOCKS_APPROVAL')
        .length,
    },
  };
}

/** The period: sums of the listed days' values (FULL totals only in FULL). */
export function summarizePeriod(
  personId: string,
  p: AttendancePeriod,
  visibility: 'FULL' | 'CLIPPED',
  days: readonly AttendanceTimesheetDay[],
): AttendanceTimesheet {
  const full = visibility === 'FULL';
  const withTotals = days.filter((d) => d.totals !== null);
  const byAssignment = new Map<
    string,
    {
      programs: Set<string | null>;
      attributedMs: number;
      attributedScheduledMs: number;
      presenceConfirmed: number;
      daysWithoutValues: number;
    }
  >();
  for (const day of days) {
    for (const a of day.assignments) {
      const acc = byAssignment.get(a.assignmentId) ?? {
        programs: new Set<string | null>(),
        attributedMs: 0,
        attributedScheduledMs: 0,
        presenceConfirmed: 0,
        daysWithoutValues: 0,
      };
      acc.programs.add(a.programId);
      if (a.attributedMs === null) acc.daysWithoutValues += 1;
      acc.attributedMs += a.attributedMs ?? 0;
      acc.attributedScheduledMs += a.attributedScheduledMs ?? 0;
      acc.presenceConfirmed += a.presence?.confirmed ?? 0;
      byAssignment.set(a.assignmentId, acc);
    }
  }
  const sum = (f: (d: AttendanceTimesheetDay) => number) => days.reduce((n, d) => n + f(d), 0);
  return {
    personId,
    from: p.from,
    to: p.to,
    period: p.period,
    visibility,
    days: [...days],
    totals: full
      ? {
          netUniqueMs: sum((d) => d.totals?.netUniqueMs ?? 0),
          uniqueScheduledMs: sum((d) => d.totals?.uniqueScheduledMs ?? 0),
          physicalMs: sum((d) => d.totals?.physicalMs ?? 0),
          daysWithoutTotals: days.length - withTotals.length,
        }
      : null,
    coveredSessionMs: full ? null : sum((d) => d.coveredSessionMs ?? 0),
    assignments: [...byAssignment]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([assignmentId, acc]) => ({
        assignmentId,
        programId: acc.programs.size === 1 ? [...acc.programs][0]! : null,
        attributedMs: acc.attributedMs,
        attributedScheduledMs: acc.attributedScheduledMs,
        presenceConfirmed: acc.presenceConfirmed,
        daysWithoutValues: acc.daysWithoutValues,
      })),
  };
}

/** FULL only: the live status from the Person's own sessions of the date. */
export function statusOf(v: AttendanceDayView): AttendanceDayListItem['status'] {
  if (v.visibility !== 'FULL') return null;
  if (v.physical?.unresolvedSession || v.sessions.some((s) => s.status === 'UNRESOLVED')) {
    return 'UNRESOLVED';
  }
  const open = v.sessions.find((s) => s.endAt === null);
  if (open) return open.breaks.some((b) => b.endAt === null) ? 'ON_BREAK' : 'CLOCKED_IN';
  return v.sessions.length > 0 ? 'CLOCKED_OUT' : 'NOT_CLOCKED_IN';
}

/** One row of the daily list, with approval state for the assignments the view shows. */
async function listItem(tx: Tx, v: AttendanceDayView): Promise<AttendanceDayListItem> {
  const summary = summarizeDay(v);
  const ids = v.assignments.map((a) => a.assignmentId);
  const approvals = new Map<
    string,
    { status: 'PENDING' | 'APPROVED' | 'REJECTED'; settled: boolean }
  >();
  if (ids.length > 0) {
    for (const row of await tx.$queryRaw<
      { assignment_id: string; status: 'PENDING' | 'APPROVED' | 'REJECTED'; settled: boolean }[]
    >`
      SELECT da.assignment_id, coalesce(ap.status::text, 'PENDING') AS status,
             coalesce(${approvalSettledSql('ap', 'da')}, false) AS settled
      FROM attendance_day_assignments da
      JOIN assignments a ON a.id = da.assignment_id AND a.person_id = da.person_id
      JOIN engagements g ON g.id = a.engagement_id AND g.kind <> 'VOLUNTEER'
      LEFT JOIN attendance_approvals ap ON ap.person_id = da.person_id
        AND ap.local_date = da.local_date AND ap.assignment_id = da.assignment_id
      WHERE da.person_id = ${v.personId}::uuid AND da.local_date = ${v.date}::date
        AND da.assignment_id = ANY(${ids}::uuid[])`) {
      approvals.set(row.assignment_id, { status: row.status, settled: row.settled === true });
    }
  }
  const starts = v.sessions.map((s) => s.startAt).sort();
  const ends = v.sessions.map((s) => s.endAt);
  return {
    personId: v.personId,
    visibility: v.visibility,
    status: statusOf(v),
    sessions: {
      count: v.sessions.length,
      firstStartAt: starts[0] ?? null,
      lastEndAt: ends.length > 0 && ends.every((e) => e !== null) ? [...ends].sort().at(-1)! : null,
    },
    derivation: summary.derivation,
    totals: summary.totals,
    coveredSessionMs: summary.coveredSessionMs,
    assignments: summary.assignments.map((a) => {
      const decision = approvals.get(a.assignmentId);
      return {
        ...a,
        approvalStatus: decision?.status ?? null,
        settled: decision ? decision.settled : null,
      };
    }),
    exceptions: summary.exceptions,
  };
}
