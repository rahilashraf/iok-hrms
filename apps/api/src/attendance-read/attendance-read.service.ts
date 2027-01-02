import { Injectable } from '@nestjs/common';
import type { AttendanceDayView } from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { coverageFor as presenceCoverageFor } from '../attendance-presence/presence-coverage.js';
import {
  liveConfirmations,
  presenceResponsibilities,
} from '../attendance-presence/presence-responsibilities.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { linkedPersonId, NOT_LINKED } from '../notifications/self-link.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { addDays } from '../scheduling/wall-time.js';
import {
  type Coverage,
  coverageFor,
  minorOkSql,
  NO_COVERAGE,
  nonSelf,
  protectedPersonSql,
  reaches,
} from '../workforce/scope-coverage.js';
import {
  type AllocationRow,
  type AssignmentDayRow,
  buildDayView,
  type DayFacts,
  type DayRow,
  type DayState,
  type ExceptionRow,
  type PairFacts,
  type PresenceCoverageRow,
  type PresenceRow,
  type SessionRow,
} from './attendance-day-view.js';
import { anyCoveredOnDate, loadPairs } from './attendance-read-access.js';

type Tx = Prisma.TransactionClient;

/** The generic refusal for an unknown, hidden or protected Person (byte-identical bodies). */
export const NOT_FOUND_PERSON = 'No person with this ID.';
const UNAVAILABLE = 'Attendance is temporarily unavailable. Try again later.';

/** The authorization route T1 established; T2 revalidates exactly this route (never wider). */
export type Route =
  | { readonly kind: 'SELF' }
  | { readonly kind: 'ORGANIZATION' }
  | { readonly kind: 'SCOPED'; readonly covered: readonly [string, PairFacts][] };

interface Snapshot {
  readonly view: AttendanceDayView;
  readonly personId: string;
  readonly route: Route;
  readonly protectedPerson: boolean;
  readonly me: boolean;
  /** Every date whose coverage T1 relied on (T2 rechecks exactly these). */
  readonly dates: readonly string[];
}

/**
 * Batch 4.5B-2: attendance day detail and self-service reads (API-CONTRACTS §6; Q10–Q16; the
 * 4.5B-2 decisions).
 *
 * **T1** is one REPEATABLE READ, READ ONLY transaction: grants, the account link, coverage,
 * historical context, the stored derivation, pending requests, sessions, allocations,
 * exceptions and presence all come from one snapshot. The consumer commits a derivation with
 * its acknowledgement atomically, so a read never mixes a derivation with another state's
 * request status. Plain SELECTs only: no row locks, no advisory locks, no attendance flags; it
 * never touches the 4.5B-1 lock order.
 *
 * **T2** (age-protected Persons only, including SELF): under the shared access-control lock
 * (`AccessMutations`, which grant and link changes take exclusively), it revalidates the exact
 * route T1 used, then records `attendance.day.protected_viewed`. The response is released only
 * after T2 commits. A failed revalidation is the generic `404`; a failed audit write is a generic
 * `503`, never with attendance data.
 */
@Injectable()
export class AttendanceReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  personDay(auth: AuthContext, personId: string, date: string): Promise<AttendanceDayView> {
    return this.read(auth, personId, date);
  }

  myDay(auth: AuthContext, date: string): Promise<AttendanceDayView> {
    return this.read(auth, null, date);
  }

  private async read(
    auth: AuthContext,
    requested: string | null,
    date: string,
  ): Promise<AttendanceDayView> {
    let snapshot: Snapshot;
    try {
      snapshot = await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          return this.snapshot(tx, auth, requested, date);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    } catch (e) {
      // Denials are recorded after T1 ends (no second connection while T1 holds one).
      if (!(e instanceof DeniedRead)) throw e;
      await this.authz.recordDenied(auth, ['attendance.read'], e.resource);
      throw forbidden();
    }
    if (snapshot.protectedPerson) await this.auditProtected(auth, snapshot, date);
    return snapshot.view;
  }

  // ---------------------------------------------------------------------------------------
  // T1: authorization and every read, one snapshot
  // ---------------------------------------------------------------------------------------

  private async snapshot(
    tx: Tx,
    auth: AuthContext,
    requested: string | null,
    date: string,
  ): Promise<Snapshot> {
    const tz = await timeZone(tx);
    const today = localDate(this.clock.now(), tz);
    const grants = await this.authz.loadGrants(auth.user.id, tx);
    const linked = await linkedPersonId(tx, auth.user.id);
    const me = requested === null;
    const resolved = await resolveReadPerson(tx, auth, grants, linked, requested, today, {
      self: 'self:attendance_day',
      other: 'attendance.day',
    });
    const { personId, read } = resolved;
    let route: Route = { kind: resolved.kind };

    const pairs = await loadPairs(tx, read, personId, tz, readDates(date));
    if (route.kind === 'ORGANIZATION' && !read.org) {
      if (!anyCoveredOnDate(pairs, date)) throw notFound();
      // Every covered pair of D−1, D and D+1: overnight pieces and exceptions are judged on
      // their own local date, so T2 must recheck each of them (never only D).
      route = { kind: 'SCOPED', covered: coveredPairs(pairs) };
    }
    const visibility = route.kind === 'SCOPED' ? 'CLIPPED' : 'FULL';
    const protectedPerson = await isProtectedPerson(tx, personId, today);
    const view = await buildViewFor(tx, {
      personId,
      date,
      tz,
      today,
      visibility,
      protectedPerson,
      pairs,
      readerPrograms: read.programs,
      load: (t, p, d, z) => this.loadFacts(t, p, d, z),
      coverageAt: this.clock.now(),
    });
    return { view, personId, route, protectedPerson, me, dates: readDates(date) };
  }

  /** The stored facts of one Person-day (a seam the regression suite observes). */
  private loadFacts(
    tx: Tx,
    personId: string,
    date: string,
    tz: string,
  ): ReturnType<typeof loadDayFacts> {
    return loadDayFacts(tx, personId, date, tz);
  }

  // ---------------------------------------------------------------------------------------
  // T2: protected-Person audit, after revalidating T1's exact route
  // ---------------------------------------------------------------------------------------

  private async auditProtected(auth: AuthContext, s: Snapshot, date: string): Promise<void> {
    const refusal = s.me ? NOT_LINKED : NOT_FOUND_PERSON;
    try {
      await this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          if (!(await stillAuthorized(tx, auth, grants, s, today(this.clock)))) {
            throw new AccessRefusal('NOT_FOUND', refusal);
          }
          await this.audit.record(
            {
              action: 'attendance.day.protected_viewed',
              outcome: 'SUCCESS',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'person', id: s.personId },
              details: {
                view: 'attendance_day',
                date,
                visibility: s.view.visibility,
                route: s.route.kind,
              },
            },
            tx,
          );
        },
        { lock: 'shared' },
      );
    } catch (e) {
      // Revalidation failures and authentication or MFA refusals keep their meaning; any other
      // failure (the audit write) is a generic 503 and no attendance data is released.
      if (e instanceof AppException || e instanceof AccessRefusal) throw e;
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
  }
}

/**
 * Revalidates the route T1 used, with current state; never widens it. `dates` are exactly the
 * dates whose coverage T1 relied on (a day view: D±1; a timesheet or list: each listed date±1).
 */
export async function stillAuthorized(
  tx: Tx,
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
  s: { readonly personId: string; readonly route: Route; readonly dates: readonly string[] },
  todayAt: (tz: string) => string,
): Promise<boolean> {
  if (s.route.kind === 'SELF') {
    return (await linkedPersonId(tx, auth.user.id)) === s.personId && holdsSelfRead(grants);
  }
  const tz = await timeZone(tx);
  const today = todayAt(tz);
  const coverage = await coverageFor(tx, auth.user.id, nonSelf(grants), [
    'attendance.read',
    'workforce.read_minors',
  ] as const);
  const read = coverage['attendance.read'];
  const minors = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT ${minorOkSql(coverage['workforce.read_minors'], Prisma.sql`${s.personId}::uuid`, today)} AS ok`;
  if (minors[0]?.ok !== true) return false;
  if (s.route.kind === 'ORGANIZATION') return read.org;
  // SCOPED: every pair T1 covered keeps every route it had in T1 (a lost pair or a lost route
  // refuses). The view was built from T1's routes: supervision releases pieces whatever
  // program they record, and a PROGRAM route shows the program id. Accepting a pair on the
  // other route alone would release what the current authorization no longer covers.
  const now = await loadPairs(tx, read, s.personId, tz, s.dates);
  return s.route.covered.every(([key, before]) => {
    const p = now.get(key);
    if (!p || !p.valid) return false;
    if (before.bySupervision && !p.bySupervision) return false;
    if (before.byProgram && before.reliableProgram !== null) {
      return p.byProgram && p.reliableProgram === before.reliableProgram;
    }
    return true;
  });
}

/** `today` in a time zone, from the injected clock. */
export function today(clock: Clock): (tz: string) => string {
  return (tz) => localDate(clock.now(), tz);
}

/**
 * Who is read, and by which route, for one requested Person (`null`: the caller's own). Shared
 * by the day view, timesheets and lists, so every read resolves a Person the same way:
 *
 * - own records (`null`, or the linked Person with a SELF `attendance.read` grant): SELF, FULL;
 * - otherwise non-SELF `attendance.read` coverage must reach somewhere (else a recorded
 *   `403`), and the Person must exist, not be MERGED and pass age protection (else the
 *   generic `404`). The caller then narrows ORGANIZATION to SCOPED per date unless `read.org`.
 */
export async function resolveReadPerson(
  tx: Tx,
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
  linked: string | null,
  requested: string | null,
  today: string,
  resources: { readonly self: string; readonly other: string },
): Promise<{ personId: string; kind: 'SELF' | 'ORGANIZATION'; read: Coverage }> {
  const selfRead = holdsSelfRead(grants);
  const me = requested === null;
  let personId: string;
  let kind: 'SELF' | 'ORGANIZATION';
  let read: Coverage = NO_COVERAGE;
  if (me) {
    if (linked === null) throw new AppException('NOT_FOUND', { detail: NOT_LINKED });
    if (!selfRead) throw new DeniedRead(resources.self);
    personId = linked;
    kind = 'SELF';
  } else if (linked === requested && selfRead) {
    personId = requested;
    kind = 'SELF';
  } else {
    personId = requested;
    const coverage = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.read',
      'workforce.read_minors',
    ] as const);
    read = coverage['attendance.read'];
    if (!reaches(read)) throw new DeniedRead(resources.other);
    const ok = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT (EXISTS (SELECT 1 FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED')
              AND ${minorOkSql(coverage['workforce.read_minors'], Prisma.sql`${personId}::uuid`, today)}) AS ok`;
    if (ok[0]?.ok !== true) throw notFound();
    kind = 'ORGANIZATION';
  }
  if (kind === 'SELF') {
    const exists = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED') AS ok`;
    if (exists[0]?.ok !== true) {
      throw me ? new AppException('NOT_FOUND', { detail: NOT_LINKED }) : notFound();
    }
  }
  return { personId, kind, read };
}

/** The covered pairs of a SCOPED reader (the CLIPPED gate's routes; T2 rechecks each). */
export function coveredPairs(
  pairs: ReadonlyMap<string, PairFacts>,
): readonly [string, PairFacts][] {
  return [...pairs].filter(
    ([, p]) => p.valid && (p.bySupervision || (p.byProgram && p.reliableProgram !== null)),
  );
}

/** Whether the Person is age-protected on `today`. */
export async function isProtectedPerson(tx: Tx, personId: string, today: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ p: boolean }[]>`
    SELECT ${protectedPersonSql(Prisma.sql`${personId}::uuid`, today)} AS p`;
  return rows[0]?.p === true;
}

/** One Person-day view from the stored facts, for the visibility the caller resolved. */
export async function buildViewFor(
  tx: Tx,
  v: {
    readonly personId: string;
    readonly date: string;
    readonly tz: string;
    readonly today: string;
    readonly visibility: 'FULL' | 'CLIPPED';
    readonly protectedPerson: boolean;
    readonly pairs: ReadonlyMap<string, PairFacts>;
    readonly readerPrograms: readonly string[];
    readonly load?: typeof loadDayFacts;
    /**
     * Imam PRESENCE exception: evaluate TIMED coverage of the date's PRESENCE duties at this
     * instant (the day view only; timesheets and lists do not show it yet).
     */
    readonly coverageAt?: Date;
  },
): Promise<AttendanceDayView> {
  const facts = await (v.load ?? loadDayFacts)(tx, v.personId, v.date, v.tz);
  const presenceCoverage = v.coverageAt
    ? await loadPresenceCoverage(tx, v.personId, v.date, v.coverageAt)
    : [];
  const authorizationIds = [
    ...new Set(facts.allocations.flatMap((a) => a.overlapAuthorizationIds)),
  ];
  const authorizations = new Map<string, { a: string; b: string }>();
  if (authorizationIds.length > 0) {
    for (const r of await tx.$queryRaw<{ id: string; a: string; b: string }[]>`
      SELECT id, assignment_a_id AS a, assignment_b_id AS b FROM overlap_authorizations
      WHERE id = ANY(${authorizationIds}::uuid[])`) {
      authorizations.set(r.id, { a: r.a, b: r.b });
    }
  }
  return buildDayView({
    ...facts,
    presenceCoverage,
    personId: v.personId,
    date: v.date,
    today: v.today,
    visibility: v.visibility,
    protectedPerson: v.protectedPerson,
    pairs: v.pairs,
    readerPrograms: v.readerPrograms,
    authorizations,
  });
}

/**
 * Imam PRESENCE exception, Stage 1: the date's published PRESENCE duties covered by one of the
 * Person's own TIMED sessions at `now` (`presence-coverage.ts`), read in the caller's snapshot
 * and never stored. Each duty is listed once, whether or not it was also confirmed directly.
 */
export async function loadPresenceCoverage(
  tx: Tx,
  personId: string,
  date: string,
  now: Date,
): Promise<PresenceCoverageRow[]> {
  const duties = await presenceResponsibilities(tx, personId, date, date);
  if (duties.length === 0) return [];
  const covered = await presenceCoverageFor(tx, personId, duties, now);
  if (covered.size === 0) return [];
  const confirmed = await liveConfirmations(tx, personId, [...covered.keys()]);
  return duties.flatMap((r) => {
    const c = covered.get(r.occurrenceId);
    if (!c) return [];
    return [
      {
        occurrenceId: r.occurrenceId,
        assignmentId: r.assignmentId,
        ownerProgramId: r.ownerProgramId,
        localDate: r.localDate,
        scheduledStart: r.anchorStart.getTime(),
        provisional: c.provisional,
        directlyConfirmed: confirmed.has(r.occurrenceId),
        sessionStart: c.sessionStart,
        sessionEnd: c.sessionEnd,
        sessionStatus: c.sessionStatus,
        workLocationId: c.workLocationId,
      },
    ];
  });
}

/** The stored facts of one Person-day (read in the caller's snapshot; never recomputed). */
export async function loadDayFacts(
  tx: Tx,
  personId: string,
  date: string,
  tz: string,
): Promise<
  Pick<
    DayFacts,
    | 'day'
    | 'assignmentDays'
    | 'allocations'
    | 'sessions'
    | 'exceptions'
    | 'presence'
    | 'pending'
    | 'ownerDayStates'
    | 'crossingSessions'
    | 'partnerPieces'
  >
> {
  const days = await tx.$queryRaw<
    {
      state: DayState;
      version: number | null;
      derived_at: Date | null;
      code: string | null;
      hash: Uint8Array | null;
      session_count: number;
      closed_session_count: number;
      physical_minutes: number;
      open_session: boolean;
      unresolved_session: boolean;
      physical_ms: bigint | null;
      net_unique_ms: bigint | null;
      unique_scheduled_ms: bigint | null;
      unscheduled_ms: bigint | null;
      ambiguous_ms: bigint | null;
      break_paid_ms: bigint | null;
      break_unpaid_ms: bigint | null;
      break_mixed_ms: bigint | null;
      break_unclassified_ms: bigint | null;
      presence_expected: number | null;
      presence_confirmed: number | null;
      presence_flagged: number | null;
    }[]
  >`
    SELECT derivation_state::text AS state, derivation_version AS version,
           derived_at, underivable_code AS code, derivation_hash AS hash,
           session_count, closed_session_count, physical_minutes, open_session,
           unresolved_session, physical_ms, net_unique_ms, unique_scheduled_ms, unscheduled_ms,
           ambiguous_ms, break_paid_ms, break_unpaid_ms, break_mixed_ms, break_unclassified_ms,
           presence_expected_count AS presence_expected,
           presence_confirmed_count AS presence_confirmed,
           presence_flagged_count AS presence_flagged
    FROM attendance_days WHERE person_id = ${personId}::uuid AND local_date = ${date}::date`;
  const d = days[0];
  const day: DayRow | null = d
    ? {
        state: d.state,
        version: d.version,
        derivedAt: d.derived_at,
        underivableCode: d.code,
        hash: d.hash === null ? null : Buffer.from(d.hash),
        sessionCount: d.session_count,
        closedSessionCount: d.closed_session_count,
        physicalMinutes: d.physical_minutes,
        openSession: d.open_session,
        unresolvedSession: d.unresolved_session,
        physicalMs: num(d.physical_ms),
        netUniqueMs: num(d.net_unique_ms),
        uniqueScheduledMs: num(d.unique_scheduled_ms),
        unscheduledMs: num(d.unscheduled_ms),
        ambiguousMs: num(d.ambiguous_ms),
        breakPaidMs: num(d.break_paid_ms),
        breakUnpaidMs: num(d.break_unpaid_ms),
        breakMixedMs: num(d.break_mixed_ms),
        breakUnclassifiedMs: num(d.break_unclassified_ms),
        presenceExpected: d.presence_expected,
        presenceConfirmed: d.presence_confirmed,
        presenceFlagged: d.presence_flagged,
      }
    : null;

  const assignmentDays: AssignmentDayRow[] = (
    await tx.$queryRaw<
      {
        assignment_id: string;
        state: DayState;
        hash: Uint8Array | null;
        attributed_ms: bigint | null;
        attributed_scheduled_ms: bigint | null;
        paid_break_ms: bigint | null;
        unpaid_break_ms: bigint | null;
        presence_expected: number | null;
        presence_confirmed: number | null;
        presence_flagged: number | null;
      }[]
    >`
      SELECT assignment_id, derivation_state::text AS state, derivation_hash AS hash,
             attributed_ms, attributed_scheduled_ms, paid_break_ms, unpaid_break_ms,
             presence_expected_count AS presence_expected,
             presence_confirmed_count AS presence_confirmed,
             presence_flagged_count AS presence_flagged
      FROM attendance_day_assignments
      WHERE person_id = ${personId}::uuid AND local_date = ${date}::date
      ORDER BY assignment_id`
  ).map((r) => ({
    assignmentId: r.assignment_id,
    state: r.state,
    hash: r.hash === null ? null : Buffer.from(r.hash),
    attributedMs: num(r.attributed_ms),
    attributedScheduledMs: num(r.attributed_scheduled_ms),
    paidBreakMs: num(r.paid_break_ms),
    unpaidBreakMs: num(r.unpaid_break_ms),
    presenceExpected: r.presence_expected,
    presenceConfirmed: r.presence_confirmed,
    presenceFlagged: r.presence_flagged,
  }));

  const allocations = await loadAllocations(
    tx,
    Prisma.sql`person_id = ${personId}::uuid
      AND (owner_date = ${date}::date OR local_date = ${date}::date)`,
  );

  // Sessions owned by the date, those any piece of the date comes from, and those an exception
  // of the date refers to (never VOID).
  const sessionIds = [...new Set(allocations.map((a) => a.sessionId))];
  const exceptionRows = await tx.$queryRaw<
    {
      type: ExceptionRow['type'];
      severity: ExceptionRow['severity'];
      status: ExceptionRow['status'] | 'SUPERSEDED';
      local_date: Date;
      owner_program_id: string | null;
      derivation_owner_date: Date | null;
      session_id: string | null;
      occurrence_id: string | null;
      assignment_id: string | null;
      start_at: string | null;
      end_at: string | null;
    }[]
  >`
    SELECT x.type::text AS type, x.severity::text AS severity, x.status::text AS status,
           x.local_date, x.owner_program_id, x.derivation_owner_date, x.session_id,
           o.id AS occurrence_id, o.assignment_id,
           x.details->>'startAt' AS start_at, x.details->>'endAt' AS end_at
    FROM attendance_exceptions x
    LEFT JOIN shift_occurrences o
      ON o.id = coalesce(x.occurrence_id, (CASE WHEN (x.details->>'occurrenceId') ~
           '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (x.details->>'occurrenceId')::uuid END))
    WHERE x.person_id = ${personId}::uuid AND x.status <> 'SUPERSEDED'
      AND (x.local_date = ${date}::date OR x.derivation_owner_date = ${date}::date)
    ORDER BY x.local_date, x.type, x.created_at, x.id`;
  const sessionRows = await tx.$queryRaw<
    {
      id: string;
      local_date: Date;
      start_at: Date;
      end_at: Date | null;
      status: SessionRow['status'];
    }[]
  >`
    SELECT id, local_date, start_at, end_at, status::text AS status FROM timed_sessions
    WHERE person_id = ${personId}::uuid AND status <> 'VOID'
      AND (local_date = ${date}::date
           OR id = ANY(${sessionIds}::uuid[])
           OR id = ANY(${exceptionRows.flatMap((e) => (e.session_id ? [e.session_id] : []))}::uuid[]))
    ORDER BY start_at, id`;
  const breakRows =
    sessionRows.length === 0
      ? []
      : await tx.$queryRaw<{ session_id: string; start_at: Date; end_at: Date | null }[]>`
          SELECT session_id, start_at, end_at FROM session_breaks
          WHERE session_id = ANY(${sessionRows.map((s) => s.id)}::uuid[])
          ORDER BY session_id, start_at`;
  const sessions: SessionRow[] = sessionRows.map((s) => ({
    id: s.id,
    ownerDate: fromDbDate(s.local_date),
    start: s.start_at.getTime(),
    end: s.end_at === null ? null : s.end_at.getTime(),
    status: s.status,
    breaks: breakRows
      .filter((b) => b.session_id === s.id)
      .map((b) => ({
        start: b.start_at.getTime(),
        end: b.end_at === null ? null : b.end_at.getTime(),
      })),
  }));
  // The FULL view lists the sessions owned by the date; others serve clipping only.
  const ownedFirst = sessions.filter((s) => s.ownerDate === date);

  const exceptions: ExceptionRow[] = exceptionRows
    .filter((e) => e.status !== 'SUPERSEDED')
    .map((e) => ({
      type: e.type,
      severity: e.severity,
      status: e.status as ExceptionRow['status'],
      localDate: fromDbDate(e.local_date),
      ownerProgramId: e.owner_program_id,
      derivationOwnerDate: e.derivation_owner_date ? fromDbDate(e.derivation_owner_date) : null,
      sessionId: e.session_id,
      occurrenceId: e.occurrence_id,
      assignmentId: e.assignment_id,
      start: instantOf(e.start_at),
      end: instantOf(e.end_at),
    }));

  const presence: PresenceRow[] = (
    await tx.$queryRaw<
      {
        occurrence_id: string | null;
        assignment_id: string | null;
        owner_program_id: string | null;
        local_date: Date;
        status: PresenceRow['status'];
        flag_reason: PresenceRow['flagReason'];
        confirmed_at: Date;
      }[]
    >`
      SELECT p.occurrence_id, p.assignment_id, p.owner_program_id,
             coalesce(p.occurrence_local_date, ev.local_date) AS local_date,
             p.status::text AS status, p.flag_reason::text AS flag_reason, p.confirmed_at
      FROM presence_confirmations p JOIN attendance_events ev ON ev.id = p.event_id
      WHERE p.person_id = ${personId}::uuid AND p.status IN ('CONFIRMED', 'FLAGGED')
        AND (p.occurrence_local_date = ${date}::date
             OR (p.occurrence_local_date IS NULL AND ev.person_id = ${personId}::uuid
                 AND ev.local_date = ${date}::date))
      ORDER BY p.confirmed_at, p.id`
  ).map((p) => ({
    occurrenceId: p.occurrence_id,
    assignmentId: p.assignment_id,
    ownerProgramId: p.owner_program_id,
    localDate: fromDbDate(p.local_date),
    status: p.status,
    flagReason: p.flag_reason,
    confirmedAt: p.confirmed_at,
  }));

  // L3: every scheduled piece overlapping the pieces and exception intervals of the view, from
  // any date, so overlap disclosure never relies on a partner that was not loaded.
  const spans = [
    ...allocations.map((a) => [a.start, a.end] as const),
    ...exceptions.flatMap((e) =>
      e.start !== null && e.end !== null ? [[e.start, e.end] as const] : [],
    ),
  ];
  const partnerPieces =
    spans.length === 0
      ? []
      : await loadAllocations(
          tx,
          Prisma.sql`person_id = ${personId}::uuid AND role <> 'UNSCHEDULED'
            AND start_at < ${new Date(spans.reduce((m, x) => Math.max(m, x[1]), -Infinity))}::timestamptz
            AND end_at > ${new Date(spans.reduce((m, x) => Math.min(m, x[0]), Infinity))}::timestamptz`,
        );

  // Sessions owned by an earlier date that reach into the date (their pieces counting for the
  // date come from that owner day's derivation), and the state of every owner day the view
  // relies on (the date, those owners, and the exceptions' derivation owners).
  const crossing = await tx.$queryRaw<{ owner: Date; closed: boolean }[]>`
    SELECT local_date AS owner, (status = 'CLOSED' AND end_at IS NOT NULL) AS closed
    FROM timed_sessions
    WHERE person_id = ${personId}::uuid AND status <> 'VOID' AND local_date < ${date}::date
      AND start_at < ((${addDays(date, 1)}::date)::timestamp AT TIME ZONE ${tz})
      AND (end_at IS NULL OR end_at > ((${date}::date)::timestamp AT TIME ZONE ${tz}))`;
  const crossingSessions = crossing.map((c) => ({
    ownerDate: fromDbDate(c.owner),
    closed: c.closed,
  }));
  const ownerDates = [
    ...new Set([
      ...crossingSessions.map((c) => c.ownerDate),
      ...exceptions.flatMap((e) => (e.derivationOwnerDate ? [e.derivationOwnerDate] : [])),
    ]),
  ].filter((d) => d !== date);
  const ownerDayStates = new Map<string, DayState>();
  if (day) ownerDayStates.set(date, day.state);
  if (ownerDates.length > 0) {
    for (const r of await tx.$queryRaw<{ local_date: Date; state: DayState }[]>`
      SELECT local_date, derivation_state::text AS state FROM attendance_days
      WHERE person_id = ${personId}::uuid AND local_date = ANY(${ownerDates}::date[])`) {
      ownerDayStates.set(fromDbDate(r.local_date), r.state);
    }
  }

  const pendingRows = await tx.$queryRaw<{ pending: boolean; retrying: boolean }[]>`
    SELECT count(*) > 0 AS pending,
           coalesce(bool_or(physical_last_error IS NOT NULL), false) AS retrying
    FROM attendance_recompute_requests
    WHERE person_id = ${personId}::uuid AND processed_at IS NULL
      AND local_date BETWEEN ${addDays(date, -2)}::date AND ${addDays(date, 2)}::date`;

  return {
    day,
    assignmentDays,
    allocations,
    sessions: [...ownedFirst, ...sessions.filter((s) => s.ownerDate !== date)],
    exceptions,
    presence,
    ownerDayStates,
    crossingSessions,
    partnerPieces,
    pending: {
      pending: pendingRows[0]?.pending === true,
      retrying: pendingRows[0]?.retrying === true,
    },
  };
}

/** A T1 refusal for lack of `attendance.read`, recorded after the snapshot ends. */
export class DeniedRead extends Error {
  constructor(readonly resource: string) {
    super('attendance read denied');
  }
}

/** The local dates whose coverage a day view may rely on (pieces and exceptions of D±1). */
export function readDates(date: string): string[] {
  return [addDays(date, -1), date, addDays(date, 1)];
}

/** Allocation pieces matching `where`, in the view's order. */
async function loadAllocations(tx: Tx, where: Prisma.Sql): Promise<AllocationRow[]> {
  return (
    await tx.$queryRaw<
      {
        owner_date: Date;
        local_date: Date;
        session_id: string;
        start_at: Date;
        end_at: Date;
        role: AllocationRow['role'];
        assignment_id: string | null;
        program_id: string | null;
        occurrence_id: string | null;
        net_ms: bigint;
        paid_break_ms: bigint;
        unpaid_break_ms: bigint;
        unclassified_break_ms: bigint;
        overlap_status: AllocationRow['overlapStatus'];
        overlap_authorization_ids: string[];
        ambiguous: boolean;
      }[]
    >`
        SELECT owner_date, local_date, session_id, start_at, end_at, role::text AS role,
               assignment_id, program_id, occurrence_id, net_ms, paid_break_ms, unpaid_break_ms,
               unclassified_break_ms, overlap_status::text AS overlap_status,
               overlap_authorization_ids, ambiguous
        FROM attendance_allocations
        WHERE ${where}
        ORDER BY start_at, end_at, role, assignment_id NULLS LAST`
  ).map((r) => ({
    ownerDate: fromDbDate(r.owner_date),
    localDate: fromDbDate(r.local_date),
    sessionId: r.session_id,
    start: r.start_at.getTime(),
    end: r.end_at.getTime(),
    role: r.role,
    assignmentId: r.assignment_id,
    programId: r.program_id,
    occurrenceId: r.occurrence_id,
    netMs: Number(r.net_ms),
    paidBreakMs: Number(r.paid_break_ms),
    unpaidBreakMs: Number(r.unpaid_break_ms),
    unclassifiedBreakMs: Number(r.unclassified_break_ms),
    overlapStatus: r.overlap_status,
    overlapAuthorizationIds: r.overlap_authorization_ids ?? [],
    ambiguous: r.ambiguous,
  }));
}

export function holdsSelfRead(grants: readonly EffectiveGrant[]): boolean {
  return grants.some((g) => g.scopeType === 'SELF' && g.permissions.has('attendance.read'));
}

export async function timeZone(reader: Tx): Promise<string> {
  const rows = await reader.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return rows[0]?.tz ?? 'America/Toronto';
}

function num(v: bigint | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('attendance duration exceeds the safe range');
  return n;
}

function instantOf(v: string | null): number | null {
  if (v === null) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function notFound(): AppException {
  return new AppException('NOT_FOUND', { detail: NOT_FOUND_PERSON });
}

export function forbidden(): AppException {
  return new AppException('FORBIDDEN', {
    detail: 'You do not have permission to perform this action.',
  });
}
