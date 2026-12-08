import { Injectable } from '@nestjs/common';
import {
  type ManualAttendanceEventRequest,
  type ManualAttendanceEventResponse,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { historicalProgramCoveredSql } from '../attendance/assignment-context.js';
import { raiseException } from '../attendance/attendance-exceptions.js';
import {
  datesBetween,
  loadPolicyFacts,
  organizationRevisionFromFacts,
  resolveFromFacts,
} from '../attendance/policy-resolution.js';
import { requestRecompute } from '../attendance/recompute-requests.js';
import {
  LINK_HISTORY_UNVERIFIED,
  selfBasis,
  selfLinks,
  unattributedPersons,
} from '../attendance-review/self-links.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import {
  assertReaches,
  assignmentCoveredSql,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
} from '../workforce/scope-coverage.js';

type Tx = Prisma.TransactionClient;
type ManualType = ManualAttendanceEventRequest['type'];

const NOT_FOUND = 'Person not found.';
const SELF_ENTRY_DETAIL = 'You cannot record your own attendance. Use a correction request.';
const PHYSICAL_TYPES = ['CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END'] as const;
const iso = (d: Date) => d.toISOString();
const dateOf = (d: Date) => d.toISOString().slice(0, 10);

interface SessionRow {
  id: string;
  status: 'OPEN' | 'UNRESOLVED';
  local_date: Date;
  start_at: Date;
  horizon_at: Date;
  long_session_minutes: number | null;
}

/**
 * Administrative manual attendance entry (Phase 4, Batch 4.3B; API-CONTRACTS §4; Owner decisions
 * 4.3-Q6 and 4.3B-D1, D2, D4, D6).
 *
 * One MANUAL event per request (CLOCK_IN, CLOCK_OUT, BREAK_START, BREAK_END): the administrator's
 * asserted instant is `occurred_at`, the server time `received_at`; the reason and USER actor are
 * kept; the evidence is append-only. In one transaction, in the approved order: the access lock
 * (shared) and session re-check (MFA for sensitive grants), user-scoped idempotency, the Person
 * row (`FOR NO KEY UPDATE`), authorization at the historical instant, eligibility, the Person's
 * current physical state, the evidence and its session or break transition, exceptions,
 * recompute requests and the audit row.
 *
 * **Authorization:** never one's own attendance (`403 SELF_ENTRY`: the Person linked now, any
 * Person the account was ever linked to, or any Person when the link history is unverifiable —
 * `self-links.ts`, PR #56 item 2); `attendance.manage` covering
 * every assignment of the Person in effect on every affected local date (PROGRAM scope through the
 * recorded program on that date, conservatively — Batch 4.1A S4; ASSIGNED_PEOPLE through
 * supervision on that date), or ORGANIZATION scope; a Person with no assignment in effect needs
 * ORGANIZATION scope; an age-protected Person also needs `workforce.read_minors`. A Person the
 * caller cannot reach is `404`, whatever the reason.
 *
 * **Chronology (4.3-Q6, 4.3B-D1):** the instant must be in the past and strictly after the
 * Person's latest PHYSICAL evidence (clock and break events; the `SESSION_ABANDONED` and
 * `SESSION_UNRESOLVED` markers are not physical punches); nothing is ever inserted before later
 * evidence (`409 ATTENDANCE_CHRONOLOGY`, a correction is Batch 4.6). A CLOCK_OUT closes the OPEN
 * session or, failing one, the latest UNRESOLVED session, at or before its recorded horizon; an
 * abandoned session followed by a later clock-in can therefore never be closed here.
 */
@Injectable()
export class ManualAttendanceService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  record(
    auth: AuthContext,
    body: ManualAttendanceEventRequest,
    key: string | null,
  ): Promise<{ status: number; body: ManualAttendanceEventResponse; replayed: boolean }> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) =>
        this.idempotency.run(
          tx,
          { actorUserId: auth.user.id, key, scope: 'POST /attendance/events', body },
          (stored) => manualAttendanceEventResponseSchema.parse(stored),
          async () => ({ status: 201, body: await this.apply(tx, auth, grants, body) }),
        ),
      // As long as capture: detection and the consumer hold the same Person lock.
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 15_000 } },
    );
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    grants: Parameters<typeof nonSelf>[0],
    body: ManualAttendanceEventRequest,
  ): Promise<ManualAttendanceEventResponse> {
    const personId = body.personId;
    if (typeof auth.user.personId === 'string' && auth.user.personId === personId) {
      throw new AppException('SELF_ENTRY', { detail: SELF_ENTRY_DETAIL });
    }
    const exists = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED'
      FOR NO KEY UPDATE`;
    if (exists.length === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);

    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.manage',
      'workforce.read_minors',
    ] as const);
    const manage = cov['attendance.manage'];
    assertReaches(manage, 'attendance.manage', 'attendance_event');
    const now = this.clock.now();
    const tz = await timeZone(tx);
    const today = localDate(now, tz);
    const minors = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`${personId}::uuid`, today)} AS ok`;
    if (minors[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);

    const at = new Date(body.occurredAt);
    const eventDate = localDate(at, tz);
    // Authority over the event's own date first: nothing about the Person's attendance is
    // revealed before it.
    await authorizeDates(tx, manage, personId, tz, [eventDate]);
    // Owner decision on PR #56, item 2: D3 with link history, as for review. Unlinking (or
    // relinking elsewhere) never makes a Person one was linked to someone else's attendance,
    // and an unverifiable history fails closed. Under the shared access lock (link changes
    // take it exclusively), after the Person is shown reachable: a refusal never reveals a
    // Person the caller cannot see. The current link was refused above, before anything.
    const basis = selfBasis(
      await selfLinks(tx, auth.user.id),
      personId,
      await unattributedPersons(tx, [personId]),
    );
    if (basis !== null) {
      throw new AccessRefusal(
        'SELF_ENTRY',
        basis === 'unverified' ? LINK_HISTORY_UNVERIFIED : SELF_ENTRY_DETAIL,
        {
          action: 'access.denied',
          details: { required: ['attendance.manage'], where: 'self_entry', basis },
          subject: { type: 'person', id: personId },
        },
      );
    }
    if (at.getTime() >= now.getTime()) {
      throw new AppException('ATTENDANCE_TIME_INVALID', {
        detail: 'A manual attendance time must be in the past.',
      });
    }

    const open = await tx.$queryRaw<SessionRow[]>`
      SELECT id, status::text AS status, local_date, start_at, horizon_at, long_session_minutes
      FROM timed_sessions WHERE person_id = ${personId}::uuid AND status = 'OPEN' FOR UPDATE`;
    const latest = await tx.$queryRaw<{ at: Date | null }[]>`
      SELECT max(occurred_at) AS at FROM attendance_events
      WHERE person_id = ${personId}::uuid AND type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[])`;
    const latestPhysical = latest[0]?.at ?? null;
    const chronology = () =>
      new AppException('ATTENDANCE_CHRONOLOGY', {
        detail:
          'This time is not after the latest recorded attendance. Earlier evidence can only be changed through a correction.',
      });
    if (latestPhysical && at.getTime() <= latestPhysical.getTime()) {
      // Reveal later evidence only to authority over its date as well.
      await authorizeDates(tx, manage, personId, tz, [localDate(latestPhysical, tz)]);
      throw chronology();
    }

    const ctx: EventContext = { tx, auth, body, personId, at, now, tz, eventDate };
    switch (body.type) {
      case 'CLOCK_IN':
        return this.clockIn(ctx, manage, open[0] ?? null);
      case 'CLOCK_OUT':
        return this.clockOut(ctx, manage, open[0] ?? null, chronology);
      case 'BREAK_START':
        return this.breakStart(ctx, manage, open[0] ?? null);
      case 'BREAK_END':
        return this.breakEnd(ctx, manage, open[0] ?? null);
    }
  }

  private async clockIn(
    c: EventContext,
    manage: Coverage,
    open: SessionRow | null,
  ): Promise<ManualAttendanceEventResponse> {
    if (open) {
      // Reveal another session only to authority over its dates as well.
      await authorizeDates(c.tx, manage, c.personId, c.tz, [
        ...datesBetween(dateOf(open.local_date), c.eventDate),
      ]);
      throw new AppException('ALREADY_CLOCKED_IN', {
        detail: 'This Person is already clocked in.',
      });
    }
    // No overlap with any earlier session's extent (an UNRESOLVED session reaches its horizon).
    const overlap = await c.tx.$queryRaw<{ id: string; local_date: Date }[]>`
      SELECT id, local_date FROM timed_sessions
      WHERE person_id = ${c.personId}::uuid AND status <> 'VOID'
        AND coalesce(end_at, horizon_at) > ${c.at}::timestamptz LIMIT 1`;
    const overlapping = overlap[0];
    if (overlapping) {
      await authorizeDates(c.tx, manage, c.personId, c.tz, [dateOf(overlapping.local_date)]);
      throw new AppException('ATTENDANCE_CHRONOLOGY', {
        detail: 'This time falls inside an earlier session. A correction is needed instead.',
      });
    }
    const revisionIds = await manualEligibility(c.tx, c.personId, c.eventDate, c.at);
    await checkDeclaration(c, false);
    const rules = await sessionRules(c.tx, c.eventDate);
    const eventId = await insertEvent(c, 'CLOCK_IN', {
      primary: true,
      sessionRulesRevisionId: rules.revisionId,
      revisionIds,
    });
    const sessionId = uuid7(c.now.getTime());
    const horizon = new Date(c.at.getTime() + rules.maxSessionMinutes * 60_000);
    await c.tx.$executeRaw`
      INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at,
                                  session_rules_revision_id, max_session_minutes, long_session_minutes,
                                  policy_revision_ids, created_at, updated_at)
      VALUES (${sessionId}::uuid, ${c.personId}::uuid, ${c.eventDate}::date, ${eventId}::uuid,
              ${c.at}::timestamptz, ${horizon}::timestamptz, ${rules.revisionId}::uuid,
              ${rules.maxSessionMinutes}, ${rules.longSessionMinutes},
              ${revisionIds}::uuid[], ${c.now}::timestamptz, ${c.now}::timestamptz)`;
    await requestRecompute(c.tx, {
      personId: c.personId,
      dates: [c.eventDate],
      eventId,
      now: c.now,
    });
    await this.auditEvent(c, eventId, sessionId, {});
    return response(c, eventId, sessionId, 'OPEN');
  }

  private async clockOut(
    c: EventContext,
    manage: Coverage,
    open: SessionRow | null,
    chronology: () => AppException,
  ): Promise<ManualAttendanceEventResponse> {
    // 4.3B-D1: the OPEN session, or else the latest UNRESOLVED one (never an older one).
    let session = open;
    if (!session) {
      const rows = await c.tx.$queryRaw<SessionRow[]>`
        SELECT id, status::text AS status, local_date, start_at, horizon_at, long_session_minutes
        FROM timed_sessions WHERE person_id = ${c.personId}::uuid AND status <> 'VOID'
        ORDER BY start_at DESC LIMIT 1 FOR UPDATE`;
      const last = rows[0];
      if (last && last.status === 'UNRESOLVED') session = last;
    }
    if (!session) {
      throw new AppException('NOT_CLOCKED_IN', {
        detail: 'This Person has no open or unresolved session to close.',
      });
    }
    await authorizeDates(
      c.tx,
      manage,
      c.personId,
      c.tz,
      datesBetween(dateOf(session.local_date), c.eventDate),
    );
    if (c.at.getTime() <= session.start_at.getTime()) throw chronology();
    if (c.at.getTime() > session.horizon_at.getTime()) {
      throw new AppException('SESSION_MAX_EXCEEDED', {
        detail: 'This time is after the latest end this session can have (its maximum length).',
      });
    }
    await checkDeclaration(c, true);
    const eventId = await insertEvent(c, 'CLOCK_OUT', { primary: true, revisionIds: [] });
    const startDate = dateOf(session.local_date);
    const openBreak = await c.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM session_breaks WHERE session_id = ${session.id}::uuid AND end_at IS NULL FOR UPDATE`;
    for (const b of openBreak) {
      await c.tx.$executeRaw`
        UPDATE session_breaks SET end_at = ${c.at}::timestamptz, end_event_id = ${eventId}::uuid,
               auto_closed = true, updated_at = ${c.now}::timestamptz
        WHERE id = ${b.id}::uuid`;
      await raiseException(c.tx, {
        personId: c.personId,
        type: 'BREAK_END_MISSING',
        localDate: startDate,
        sessionId: session.id,
        breakId: b.id,
        eventId,
        dedupe: `BREAK_END_MISSING:${b.id}`,
        details: {},
        now: c.now,
      });
    }
    await c.tx.$executeRaw`
      UPDATE timed_sessions SET status = 'CLOSED', end_at = ${c.at}::timestamptz,
             end_event_id = ${eventId}::uuid, version = version + 1, updated_at = ${c.now}::timestamptz
      WHERE id = ${session.id}::uuid`;
    const minutes = Math.floor((c.at.getTime() - session.start_at.getTime()) / 60_000);
    if (session.long_session_minutes !== null && minutes > session.long_session_minutes) {
      await raiseException(c.tx, {
        personId: c.personId,
        type: 'LONG_SESSION',
        localDate: startDate,
        sessionId: session.id,
        eventId,
        dedupe: `LONG_SESSION:${session.id}`,
        details: { durationMinutes: minutes, thresholdMinutes: session.long_session_minutes },
        now: c.now,
      });
    }
    await requestRecompute(c.tx, {
      personId: c.personId,
      dates: [...datesBetween(startDate, c.eventDate), c.eventDate],
      eventId,
      now: c.now,
    });
    // 4.3B-D2: an UNRESOLVED session's MISSING_CLOCK_OUT stays OPEN (never auto-resolved); the
    // audit row references it (the exception's cause and details are immutable).
    const details: Record<string, unknown> = {};
    if (session.status === 'UNRESOLVED') {
      const exceptions = await c.tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM attendance_exceptions
        WHERE session_id = ${session.id}::uuid AND type = 'MISSING_CLOCK_OUT' AND status = 'OPEN'
        ORDER BY id`;
      details.closedUnresolved = true;
      details.openExceptionIds = exceptions.map((e) => e.id);
    }
    await this.auditEvent(c, eventId, session.id, details);
    return response(c, eventId, session.id, 'CLOSED');
  }

  private async breakStart(
    c: EventContext,
    manage: Coverage,
    open: SessionRow | null,
  ): Promise<ManualAttendanceEventResponse> {
    if (!open)
      throw new AppException('NOT_CLOCKED_IN', { detail: 'This Person is not clocked in.' });
    await authorizeDates(
      c.tx,
      manage,
      c.personId,
      c.tz,
      datesBetween(dateOf(open.local_date), c.eventDate),
    );
    const breaks = await c.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM session_breaks WHERE session_id = ${open.id}::uuid AND end_at IS NULL FOR UPDATE`;
    if (breaks.length > 0) {
      throw new AppException('BREAK_ALREADY_OPEN', { detail: 'A break is already open.' });
    }
    if (c.at.getTime() >= open.horizon_at.getTime()) {
      throw new AppException('SESSION_MAX_EXCEEDED', {
        detail: 'A break must start before the session reaches its maximum length.',
      });
    }
    const revisionIds = await manualEligibility(c.tx, c.personId, c.eventDate, c.at);
    await checkDeclaration(c, false);
    const eventId = await insertEvent(c, 'BREAK_START', { primary: true, revisionIds });
    await c.tx.$executeRaw`
      INSERT INTO session_breaks (id, session_id, person_id, start_event_id, start_at, created_at, updated_at)
      VALUES (${uuid7(c.now.getTime())}::uuid, ${open.id}::uuid, ${c.personId}::uuid, ${eventId}::uuid,
              ${c.at}::timestamptz, ${c.now}::timestamptz, ${c.now}::timestamptz)`;
    await requestRecompute(c.tx, {
      personId: c.personId,
      dates: [...datesBetween(dateOf(open.local_date), c.eventDate), c.eventDate],
      eventId,
      now: c.now,
    });
    await this.auditEvent(c, eventId, open.id, {});
    return response(c, eventId, open.id, 'OPEN');
  }

  private async breakEnd(
    c: EventContext,
    manage: Coverage,
    open: SessionRow | null,
  ): Promise<ManualAttendanceEventResponse> {
    if (!open)
      throw new AppException('NOT_CLOCKED_IN', { detail: 'This Person is not clocked in.' });
    await authorizeDates(
      c.tx,
      manage,
      c.personId,
      c.tz,
      datesBetween(dateOf(open.local_date), c.eventDate),
    );
    const breaks = await c.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM session_breaks WHERE session_id = ${open.id}::uuid AND end_at IS NULL FOR UPDATE`;
    const brk = breaks[0];
    if (!brk) throw new AppException('NO_OPEN_BREAK', { detail: 'No break is open.' });
    if (c.at.getTime() > open.horizon_at.getTime()) {
      throw new AppException('SESSION_MAX_EXCEEDED', {
        detail: 'This time is after the latest end this session can have (its maximum length).',
      });
    }
    await checkDeclaration(c, true);
    const eventId = await insertEvent(c, 'BREAK_END', { primary: true, revisionIds: [] });
    await c.tx.$executeRaw`
      UPDATE session_breaks SET end_at = ${c.at}::timestamptz, end_event_id = ${eventId}::uuid,
             updated_at = ${c.now}::timestamptz
      WHERE id = ${brk.id}::uuid`;
    await requestRecompute(c.tx, {
      personId: c.personId,
      dates: [...datesBetween(dateOf(open.local_date), c.eventDate), c.eventDate],
      eventId,
      now: c.now,
    });
    await this.auditEvent(c, eventId, open.id, {});
    return response(c, eventId, open.id, 'OPEN');
  }

  private async auditEvent(
    c: EventContext,
    eventId: string,
    sessionId: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      {
        action: 'attendance.event.recorded',
        actor: { type: 'USER', userId: c.auth.user.id },
        subject: { type: 'attendance_event', id: eventId },
        reason: c.body.reason,
        details: {
          source: 'MANUAL',
          type: c.body.type,
          // Audit redaction treats any key containing "session" as a secret: a neutral name.
          timedSpanId: sessionId,
          occurredAt: iso(c.at),
          ...extra,
        },
      },
      c.tx,
    );
  }
}

interface EventContext {
  readonly tx: Tx;
  readonly auth: AuthContext;
  readonly body: ManualAttendanceEventRequest;
  readonly personId: string;
  readonly at: Date;
  readonly now: Date;
  readonly tz: string;
  readonly eventDate: string;
}

function response(
  c: EventContext,
  eventId: string,
  sessionId: string,
  sessionStatus: 'OPEN' | 'CLOSED',
): ManualAttendanceEventResponse {
  return {
    result: 'RECORDED',
    eventId,
    type: c.body.type,
    occurredAt: iso(c.at),
    receivedAt: iso(c.now),
    localDate: c.eventDate,
    sessionId,
    sessionStatus,
  };
}

async function timeZone(tx: Tx): Promise<string> {
  const org = await tx.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return org[0]?.tz ?? 'America/Toronto';
}

/**
 * `attendance.manage` over every assignment of the Person in effect on each date, or
 * ORGANIZATION scope (4.3-Q6). PROGRAM scope counts through the program recorded on that date
 * (exactly one reliable program; Batch 4.1A S4, conservative); ASSIGNED_PEOPLE through
 * supervision on that date. No assignment in effect: ORGANIZATION only. Nothing covered: 404
 * (nothing is revealed); partly covered: 403.
 */
async function authorizeDates(
  tx: Tx,
  manage: Coverage,
  personId: string,
  tz: string,
  dates: readonly string[],
): Promise<void> {
  if (manage.org) return;
  let total = 0;
  let covered = 0;
  // A date with no assignment in effect needs ORGANIZATION scope (4.3-Q6).
  let unassignedDate = false;
  for (const d of new Set(dates)) {
    const rows = await tx.$queryRaw<{ covered: boolean }[]>`
      SELECT (${assignmentCoveredSql({ ...manage, programs: [] }, 'a', d)}
              OR ${historicalProgramCoveredSql(manage.programs, 'a', tz, d)}) AS covered
      FROM assignments a JOIN engagements e ON e.id = a.engagement_id
      WHERE a.person_id = ${personId}::uuid AND a.status = 'ACTIVE' AND e.status = 'ACTIVE'
        AND a.start_date <= ${d}::date AND (a.end_date IS NULL OR a.end_date >= ${d}::date)
        AND e.start_date <= ${d}::date AND (e.end_date IS NULL OR e.end_date >= ${d}::date)`;
    if (rows.length === 0) unassignedDate = true;
    total += rows.length;
    covered += rows.filter((r) => r.covered).length;
  }
  if (covered === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
  if (covered < total || unassignedDate) {
    throw new AccessRefusal(
      'FORBIDDEN',
      'This entry affects assignments outside your authority. It needs attendance authority over every affected assignment, or organization-wide.',
      {
        action: 'access.denied',
        details: { required: ['attendance.manage'], where: 'attendance_event_all_assignments' },
        subject: { type: 'workforce.person', id: personId },
      },
    );
  }
}

/**
 * The Person may have manual TIMED evidence at that instant: at least one assignment in effect
 * on its date whose policy (resolved with the assignment's context at the instant) is TIMED and
 * lists MANUAL among its recording methods. Returns those policy revisions.
 */
async function manualEligibility(
  tx: Tx,
  personId: string,
  date: string,
  at: Date,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM assignments a JOIN engagements e ON e.id = a.engagement_id
    WHERE a.person_id = ${personId}::uuid AND a.status = 'ACTIVE' AND e.status = 'ACTIVE'
      AND a.start_date <= ${date}::date AND (a.end_date IS NULL OR a.end_date >= ${date}::date)
      AND e.start_date <= ${date}::date AND (e.end_date IS NULL OR e.end_date >= ${date}::date)
    ORDER BY a.id`;
  const revisions = new Set<string>();
  if (rows.length > 0) {
    const facts = await loadPolicyFacts(tx, {
      assignmentIds: rows.map((r) => r.id),
      from: date,
      to: date,
    });
    for (const { id } of rows) {
      const outcome = resolveFromFacts(facts, id, date, at);
      if (!outcome.ok) continue;
      const { mode, rules } = outcome.resolution;
      if (mode === 'TIMED' && rules.recordingMethods.includes('MANUAL')) {
        revisions.add(outcome.resolution.revisionId);
      }
    }
  }
  if (revisions.size === 0) {
    throw new AppException('ACTION_NOT_PERMITTED', {
      detail:
        'No assignment of this Person allowed manually recorded timed attendance at that time.',
    });
  }
  return [...revisions].sort();
}

/** P4-D29 / 4.3-Q3: ORGANIZATION session rules on the start date; fail closed. */
async function sessionRules(
  tx: Tx,
  date: string,
): Promise<{ revisionId: string; maxSessionMinutes: number; longSessionMinutes: number | null }> {
  const facts = await loadPolicyFacts(tx, { assignmentIds: [], from: date, to: date });
  const outcome = organizationRevisionFromFacts(facts, date);
  const session = outcome.ok ? outcome.revision?.rules.session : undefined;
  if (!outcome.ok || !outcome.revision || !session) {
    throw new AppException('SESSION_RULES_UNAVAILABLE', {
      detail: 'The organization attendance policy for that date has no session rules.',
    });
  }
  return {
    revisionId: outcome.revision.id,
    maxSessionMinutes: session.maxSessionMinutes,
    longSessionMinutes: session.longSessionMinutes,
  };
}

/**
 * P4-D15: a declaration names one of the Person's own assignments in effect on the event's date
 * (for closing events: any of their own ACTIVE assignments, review L5 of 4.3A); stored only.
 */
async function checkDeclaration(c: EventContext, closing: boolean): Promise<void> {
  const id = c.body.assignmentId ?? null;
  if (id === null) return;
  const rows = closing
    ? await c.tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM assignments
        WHERE id = ${id}::uuid AND person_id = ${c.personId}::uuid AND status = 'ACTIVE'`
    : await c.tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM assignments
        WHERE id = ${id}::uuid AND person_id = ${c.personId}::uuid AND status = 'ACTIVE'
          AND start_date <= ${c.eventDate}::date
          AND (end_date IS NULL OR end_date >= ${c.eventDate}::date)`;
  if (rows.length === 0) {
    throw new AppException('VALIDATION_FAILED', {
      errors: [
        {
          location: 'body',
          path: 'assignmentId',
          code: 'invalid',
          message: 'is not one of this Person’s assignments on that date',
        },
      ],
    });
  }
}

async function insertEvent(
  c: EventContext,
  type: ManualType,
  options: {
    readonly primary: boolean;
    readonly sessionRulesRevisionId?: string;
    readonly revisionIds: readonly string[];
  },
): Promise<string> {
  const id = uuid7(c.now.getTime());
  await c.tx.$executeRaw`
    INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
      actor_user_id, reason, declared_assignment_id, session_rules_revision_id, policy_revision_ids)
    VALUES (${id}::uuid, ${c.personId}::uuid, ${type}::attendance_event_type, 'MANUAL',
            ${c.at}::timestamptz, ${c.now}::timestamptz, ${c.eventDate}::date,
            ${c.auth.user.id}::uuid, ${c.body.reason},
            ${options.primary ? (c.body.assignmentId ?? null) : null}::uuid,
            ${options.sessionRulesRevisionId ?? null}::uuid, ${[...options.revisionIds]}::uuid[])`;
  return id;
}
