import { Injectable } from '@nestjs/common';
import {
  type ManualAttendanceEventRequest,
  type ManualAttendanceEventResponse,
  manualAttendanceEventResponseSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { raiseException } from '../attendance/attendance-exceptions.js';
import { datesBetween } from '../attendance/policy-resolution.js';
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
import { latestEffectiveInstant } from '../attendance-correction/evidence.js';
import {
  assertReaches,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
} from '../workforce/scope-coverage.js';
import {
  authorizeDates,
  manualEligibility,
  NOT_FOUND,
  sessionRules,
  timeZone,
} from './manual-authority.js';

type Tx = Prisma.TransactionClient;
type Grants = Parameters<typeof nonSelf>[0];
type ManualType = ManualAttendanceEventRequest['type'];

const SELF_ENTRY_DETAIL = 'You cannot record your own attendance. Use a correction request.';
const iso = (d: Date) => d.toISOString();
const dateOf = (d: Date) => d.toISOString().slice(0, 10);

interface SessionRow {
  id: string;
  status: 'OPEN' | 'UNRESOLVED';
  local_date: Date;
  start_at: Date;
  horizon_at: Date;
  long_session_minutes: number | null;
  /** Batch 4.6-min B: CAPTURE, or RECONSTRUCTED by a correction (absent on the OPEN query). */
  origin?: string;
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
 * **Chronology (4.3-Q6, 4.3B-D1; Batch 4.6-min B decision B-8):** the instant must be in the past
 * and strictly after the latest **effective instant of live** PHYSICAL evidence (clock and break
 * events after their corrections and voids; the `SESSION_ABANDONED` and `SESSION_UNRESOLVED`
 * markers are not physical punches); nothing is ever inserted before later evidence
 * (`409 ATTENDANCE_CHRONOLOGY`; back-dated evidence only through an accepted correction request). A CLOCK_OUT closes the OPEN
 * session or, failing one, the latest UNRESOLVED session, at or before its recorded horizon; an
 * abandoned session followed by a later clock-in can therefore never be closed here.
 *
 * **Protected Persons (TF1):** for a Person age-protected today, one minimal
 * `attendance.event.protected_viewed` row keyed to the Person (`{view: 'attendance_events',
 * operation: 'record', items: 1}`) in the same transaction, because `attendance.event.recorded` is
 * keyed to the event (as correct and void, OPEN-DECISIONS §0r item 2); a failed write is `503`.
 *
 * **Replay (TF2):** an idempotent replay releases the stored response again, so it needs the
 * caller's current authority (IdempotencyService contract), as correct, void and accept do: the
 * same Person checks in the same order as a first attempt, every date the stored response relied
 * on (the session's start date to the event's date), the self-entry rule with link history, and
 * the protected-view row with `replayed: true`. Any refusal rolls back; a replay writes no
 * evidence.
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
      async (tx, grants) => {
        const result = await this.idempotency.run(
          tx,
          { actorUserId: auth.user.id, key, scope: 'POST /attendance/events', body },
          (stored) => manualAttendanceEventResponseSchema.parse(stored),
          async () => ({ status: 201, body: await this.apply(tx, auth, grants, body) }),
        );
        if (result.replayed) await this.authorizeReplay(tx, auth, grants, body, result.body);
        return result;
      },
      // As long as capture: detection and the consumer hold the same Person lock.
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 15_000 } },
    );
  }

  /**
   * TF2: the replay's checks, in a first attempt's order (see the class comment). The stored
   * response was released for its event's date and its session's dates, so all of them must
   * still be covered now; the session row is never deleted (database guard), so a missing one
   * fails closed.
   */
  private async authorizeReplay(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    body: ManualAttendanceEventRequest,
    stored: ManualAttendanceEventResponse,
  ): Promise<void> {
    const personId = body.personId;
    const p = await this.authorizePerson(tx, auth, grants, personId);
    await authorizeDates(tx, p.manage, personId, p.tz, [stored.localDate]);
    await refuseSelf(tx, auth, personId);
    const session = await tx.$queryRaw<{ local_date: Date }[]>`
      SELECT local_date FROM timed_sessions
      WHERE id = ${stored.sessionId}::uuid AND person_id = ${personId}::uuid`;
    const start = session[0];
    if (!start) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    await authorizeDates(
      tx,
      p.manage,
      personId,
      p.tz,
      datesBetween(dateOf(start.local_date), stored.localDate),
    );
    await this.protectedView(tx, auth, personId, p.now, p.tz, true);
  }

  /**
   * The Person-level checks, in the approved order: the current link first, then the Person
   * (locked), reach of `attendance.manage`, and `workforce.read_minors` for a protected Person.
   * A Person the caller cannot reach is `404`, whatever the reason.
   */
  private async authorizePerson(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    personId: string,
  ): Promise<{ manage: Coverage; tz: string; now: Date }> {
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
    return { manage, tz, now };
  }

  /**
   * TF1: a response about a Person age-protected today is also recorded by Person, because
   * `attendance.event.recorded` is keyed to the event (as correct and void; OPEN-DECISIONS §0r
   * item 2). Minimal details only. A failure is a `503` and rolls the whole request back.
   */
  private async protectedView(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    now: Date,
    tz: string,
    replayed: boolean,
  ): Promise<void> {
    try {
      const prot = await tx.$queryRaw<{ protected: boolean }[]>`
        SELECT ${protectedPersonSql(Prisma.sql`${personId}::uuid`, localDate(now, tz))} AS protected`;
      if (prot[0]?.protected !== true) return;
      await this.audit.record(
        {
          action: 'attendance.event.protected_viewed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'person', id: personId },
          details: {
            view: 'attendance_events',
            operation: 'record',
            items: 1,
            ...(replayed ? { replayed: true } : {}),
          },
        },
        tx,
      );
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail: 'The entry could not be recorded. Nothing was changed; try again.',
      });
    }
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    body: ManualAttendanceEventRequest,
  ): Promise<ManualAttendanceEventResponse> {
    const personId = body.personId;
    const { manage, tz, now } = await this.authorizePerson(tx, auth, grants, personId);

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
    await refuseSelf(tx, auth, personId);
    if (at.getTime() >= now.getTime()) {
      throw new AppException('ATTENDANCE_TIME_INVALID', {
        detail: 'A manual attendance time must be in the past.',
      });
    }

    const open = await tx.$queryRaw<SessionRow[]>`
      SELECT id, status::text AS status, local_date, start_at, horizon_at, long_session_minutes
      FROM timed_sessions WHERE person_id = ${personId}::uuid AND status = 'OPEN' FOR UPDATE`;
    const latestPhysical = await latestEffectiveInstant(tx, personId);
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
    let recorded: ManualAttendanceEventResponse;
    switch (body.type) {
      case 'CLOCK_IN':
        recorded = await this.clockIn(ctx, manage, open[0] ?? null);
        break;
      case 'CLOCK_OUT':
        recorded = await this.clockOut(ctx, manage, open[0] ?? null, chronology);
        break;
      case 'BREAK_START':
        recorded = await this.breakStart(ctx, manage, open[0] ?? null);
        break;
      case 'BREAK_END':
        recorded = await this.breakEnd(ctx, manage, open[0] ?? null);
        break;
    }
    await this.protectedView(tx, auth, personId, now, tz, false);
    return recorded;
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
        SELECT id, status::text AS status, local_date, start_at, horizon_at, long_session_minutes,
               origin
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
    // Batch 4.6-min B (v5 V4-9, enforced by the database): a session rebuilt by a correction is
    // closed only by an accepted MISSING_PUNCH CLOCK_OUT request, never by manual entry.
    if (session.origin === 'RECONSTRUCTED') {
      throw new AppException('ATTENDANCE_CHRONOLOGY', {
        detail:
          'This session was rebuilt by a correction. Only an accepted correction request can close it.',
      });
    }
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

/** D3 with link history: never an account that is or was linked to the Person (fail closed). */
async function refuseSelf(tx: Tx, auth: AuthContext, personId: string): Promise<void> {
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
