import { Injectable } from '@nestjs/common';
import {
  type AttendanceCorrectionAccept,
  type AttendanceCorrectionAcceptResponse,
  attendanceCorrectionAcceptResponseSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { raiseException } from '../attendance/attendance-exceptions.js';
import { datesBetween } from '../attendance/policy-resolution.js';
import { requestRecompute } from '../attendance/recompute-requests.js';
import {
  type Change,
  type Ctx,
  AttendanceCorrectionService,
} from '../attendance-correction/attendance-correction.service.js';
import {
  appendChainEvent,
  assertFits,
  breaksOf,
  type BreakRow,
  chronology,
  dateOf,
  effectiveOf,
  enterReconstruction,
  insertReconstructed,
  loadChain,
  lockSession,
  MAX_CORRECTION_MS,
  type Plan,
  planReplacement,
  PHYSICAL_TYPES,
  raiseReplacementExceptions,
  rowDates,
  type SessionRow,
  sessionDates,
  supersedeMissingClockIn,
  supersedeSessionExceptions,
  voidSession,
} from '../attendance-correction/evidence.js';
import {
  idempotencyKeyRequired,
  sessionRoots,
} from '../attendance-correction/attendance-correction.service.js';
import {
  authorizeDates,
  manualEligibility,
  resolvedRevisions,
  sessionRules,
} from '../attendance-manual/manual-authority.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { protectedPersonSql } from '../workforce/scope-coverage.js';
import {
  type Decision,
  lockDecision,
  type RequestRow,
  toRequest,
} from './correction-requests.service.js';

type Tx = Prisma.TransactionClient;
type Response = AttendanceCorrectionAcceptResponse;

const UNAVAILABLE = 'The decision could not be recorded. Nothing was changed; try again.';

const COLUMNS = Prisma.sql`r.id, r.person_id, r.requested_by_user_id, r.local_date,
  r.kind::text AS kind, r.proposed, r.reason, r.status::text AS status, r.version, r.created_at,
  r.withdrawn_at, r.decided_at, r.decision_reason, r.decided_by_id, r.basis_head_event_id`;

/** The longest any session can be (the contract's `maxSessionMinutes` bound): the search window. */
const SEARCH_MS = 1440 * 60_000;
const notApplicable = (detail: string) => new AppException('CORRECTION_NOT_APPLICABLE', { detail });

/** What one acceptance did, for the response and the audit. */
interface Outcome {
  readonly resultEventId: string;
  readonly voidedSessionId: string | null;
  readonly sessionId: string | null;
  readonly voidEventId: string | null;
  readonly recoveredSessionId: string | null;
  readonly carriedBreakIds: readonly string[] | null;
  readonly resolvedExceptionIds: readonly string[];
  /** Affected dates (before the recording date is added). */
  readonly dates: readonly string[];
}

/** A live orphan CLOCK_OUT and its effective instant. */
interface Orphan {
  readonly id: string;
  readonly at: Date;
}

/**
 * Batch 4.6-min B: `POST /attendance/correction-requests/:id/accept`
 * (BATCH-4.6MIN-B-DESIGN §3.6, §5.2, §14.2, §14.3; Owner decisions B-5, B-6, B-18, B-19, D-1, D-2,
 * D-3, D-11, D-15, D-18, R-1, R-2, C-1, C-2).
 *
 * One READ COMMITTED transaction under the shared access lock: user-scoped idempotency, then the
 * reject preamble ({@link lockDecision}: `404`, `403 SELF_APPROVAL` with link history, the Person
 * and request locks, D1 coverage, version and state), then applicability, authorization over every
 * affected date, validation (nothing is written on any refusal) and the writes. The decider records
 * the result (a CORRECTION for WRONG_TIME, a new MANUAL root for MISSING_PUNCH) with the decision
 * reason; the database binds it to the request and checks the effect at commit.
 *
 * - **WRONG_TIME**: the CORRECTION supersedes exactly the head recorded at submit, or
 *   `409 CORRECTION_REQUEST_STALE`; then the §3 replacement (shared with `…/correct`).
 * - **MISSING_PUNCH CLOCK_OUT**: closes in place the single UNRESOLVED session whose extent holds
 *   the instant (D-1: its marker predates this transaction), auto-closing an open break after the
 *   request is accepted (A32), and resolves its OPEN MISSING_CLOCK_OUT by the decider, audited
 *   `basis: 'correction_request_accepted'` (B-19).
 * - **MISSING_PUNCH CLOCK_IN**: a RECONSTRUCTED CLOSED session from the instant to the single live
 *   orphan clock-out after it within the maximum length (B-18). Refused `409 RECOVERY_BREAKS_VOIDED`
 *   when that orphan was orphaned by a CLOCK_IN void that voided break pairs (C-2). With
 *   `voidClockIn`, the combined operation (§14.3): the CLOCK_IN is voided and the recovered session
 *   carries the voided session's breaks; refused `409 ATTENDANCE_POLICY_CHANGED` when the rules at
 *   the instant differ from the session's (C-1).
 * - **MISSING_PUNCH BREAK_END**: a replacement whose auto-closed (or open) break ends at the instant.
 * - BREAK_START, WRONG_ASSIGNMENT, OTHER: `409 CORRECTION_NOT_APPLICABLE` (B-5, B-11).
 */
@Injectable()
export class CorrectionAcceptanceService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly corrections: AttendanceCorrectionService,
  ) {}

  accept(
    auth: AuthContext,
    id: string,
    body: AttendanceCorrectionAccept,
    key: string | null,
  ): Promise<{ status: number; body: Response; replayed: boolean }> {
    if (key === null) return Promise.reject(idempotencyKeyRequired());
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const result = await this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: 'POST /attendance/correction-requests/:id/accept',
            body: { requestId: id, ...body },
          },
          (stored) => attendanceCorrectionAcceptResponseSchema.parse(stored),
          async () => ({ status: 200, body: await this.apply(tx, auth, grants, id, body) }),
        );
        if (result.replayed) await this.authorizeReplay(tx, auth, grants, id, body.version);
        return result;
      },
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 15_000 } },
    );
  }

  /**
   * A replay releases the stored acceptance again, so it needs the caller's current authority
   * (IdempotencyService contract; pre-merge review L1): the decider checks in the same order
   * (requester and link history, reach, `workforce.read_minors`, the request's date), every date
   * the acceptance affected (from its own audit row), and the protected-view row. Any refusal
   * rolls back; a replay writes nothing else.
   */
  private async authorizeReplay(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    id: string,
    version: number,
  ): Promise<void> {
    const now = this.clock.now();
    const d = await lockDecision(tx, auth, grants, id, version, now, { replay: true });
    const recorded = await tx.$queryRaw<{ dates: string[] | null }[]>`
      SELECT ARRAY(SELECT jsonb_array_elements_text(a.details->'affectedDates')) AS dates
      FROM audit_events a
      WHERE a.action = 'attendance.correction_request.accepted'
        AND a.subject_type = 'attendance_correction_request'
        AND lower(a.subject_id) = lower(${id})
      ORDER BY a.occurred_at DESC LIMIT 1`;
    const dates = recorded[0]?.dates;
    // The acceptance is always audited in its transaction; without the row, fail closed.
    if (!dates || dates.length === 0)
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    await authorizeDates(tx, d.manage, d.personId, d.tz, [...dates].sort());
    try {
      const prot = await tx.$queryRaw<{ protected: boolean }[]>`
        SELECT ${protectedPersonSql(Prisma.sql`${d.personId}::uuid`, d.today)} AS protected`;
      if (prot[0]?.protected === true) {
        await this.audit.record(
          {
            action: 'attendance.correction_request.protected_viewed',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person', id: d.personId },
            details: {
              view: 'attendance_correction_requests',
              operation: 'accept',
              items: 1,
              replayed: true,
            },
          },
          tx,
        );
      }
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    id: string,
    body: AttendanceCorrectionAccept,
  ): Promise<Response> {
    const now = this.clock.now();
    const d = await lockDecision(tx, auth, grants, id, body.version, now);
    const { row } = d;
    const proposed = row.proposed as Record<string, string>;
    const punch = row.kind === 'MISSING_PUNCH' ? proposed.type : null;
    if (body.voidClockIn && punch !== 'CLOCK_IN') {
      throw notApplicable('Only a missing clock-in request can void a clock-in.');
    }
    const c: AcceptCtx = { tx, auth, d, now, reason: body.reason };
    let outcome: Outcome;
    switch (row.kind) {
      case 'WRONG_TIME':
        outcome = await this.wrongTime(
          c,
          proposed.eventId!,
          new Date(proposed.correctedOccurredAt!),
        );
        break;
      case 'MISSING_PUNCH': {
        const at = new Date(proposed.occurredAt!);
        if (punch === 'CLOCK_OUT') outcome = await this.missingClockOut(c, at);
        else if (punch === 'CLOCK_IN') outcome = await this.missingClockIn(c, at, body.voidClockIn);
        else if (punch === 'BREAK_END') outcome = await this.missingBreakEnd(c, at);
        else {
          // B-5: a lone break start has no end, and inventing one changes paid time.
          throw notApplicable('A missing break start cannot be accepted. Reject the request.');
        }
        break;
      }
      default:
        // B-11 / D5: still deferred.
        throw notApplicable('This kind of request cannot be accepted yet. Reject the request.');
    }
    return this.finish(c, outcome);
  }

  // ------------------------------------------------------------------------------------------
  // WRONG_TIME (§3.6, B-6, D-3)
  // ------------------------------------------------------------------------------------------

  private async wrongTime(c: AcceptCtx, eventId: string, at: Date): Promise<Outcome> {
    const { tx, d, now } = c;
    const target = await this.corrections.loadTarget(tx, eventId);
    if (!target || target.chain.personId !== d.personId) {
      throw notApplicable('The attendance record named in the request no longer exists.');
    }
    const change: Change = { kind: 'CORRECT', at, reason: c.reason };
    await authorizeDates(
      tx,
      d.manage,
      d.personId,
      d.tz,
      await this.corrections.affectedDates(tx, target, change, d.tz),
    );
    // The request was made against the head recorded at submit (a request from before the
    // migration has none: it was made against the uncorrected evidence).
    const basis = c.d.row.basis_head_event_id ?? target.chain.rootId;
    if (target.chain.headId !== basis) {
      throw new AppException('CORRECTION_REQUEST_STALE', {
        detail:
          'This attendance record has changed since the request was made. Reject the request; the employee can submit a new one.',
      });
    }
    this.corrections.validateTarget(target, target.chain.headId, change, now);
    const ctx: Ctx = {
      tx,
      auth: c.auth,
      personId: d.personId,
      tz: d.tz,
      now,
      manage: d.manage,
      change,
      target,
    };
    const res = await this.corrections.moveEvent(ctx, at);
    await this.acceptRow(c, res.eventId);
    return {
      resultEventId: res.eventId,
      voidedSessionId: res.voidedSessionId,
      sessionId: res.replacementSessionId,
      voidEventId: null,
      recoveredSessionId: null,
      carriedBreakIds: null,
      resolvedExceptionIds: [],
      dates: res.affectedDates,
    };
  }

  // ------------------------------------------------------------------------------------------
  // MISSING_PUNCH CLOCK_OUT (§3.6, 4.3B-D1, B-19, D-1, D-2, A32)
  // ------------------------------------------------------------------------------------------

  private async missingClockOut(c: AcceptCtx, at: Date): Promise<Outcome> {
    const { tx, d, now } = c;
    const candidates = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM timed_sessions
      WHERE person_id = ${d.personId}::uuid AND status = 'UNRESOLVED'
        AND start_at < ${at}::timestamptz AND horizon_at >= ${at}::timestamptz
      ORDER BY start_at FOR UPDATE`;
    if (candidates.length !== 1) {
      await this.searched(c, new Date(at.getTime() - SEARCH_MS), at);
    }
    if (candidates.length === 0) {
      throw notApplicable('No unresolved session of this Person can end at this time.');
    }
    if (candidates.length > 1) {
      throw new AppException('ATTENDANCE_CORRECTION_AMBIGUOUS', {
        detail: 'More than one session could end at this time.',
      });
    }
    const s = (await lockSession(tx, candidates[0]!.id))!;
    const dates = new Set([...rowDates(s, d.tz), localDate(at, d.tz)]);
    await authorizeDates(tx, d.manage, d.personId, d.tz, [...dates].sort());
    // D-1 (N8-2): the session became UNRESOLVED in an earlier transaction, through its marker.
    const marker = await tx.$queryRaw<{ earlier: boolean }[]>`
      SELECT (created_xid IS DISTINCT FROM pg_current_xact_id()) AS earlier
      FROM attendance_events WHERE id = ${s.unresolved_event_id}::uuid`;
    if (marker[0]?.earlier !== true) {
      throw chronology('This session is not unresolved.');
    }
    const breaks = await breaksOf(tx, s.id);
    for (const b of breaks) {
      if (b.start_at.getTime() > at.getTime() || (b.end_at && b.end_at.getTime() > at.getTime())) {
        throw chronology('The session would end before one of its breaks.');
      }
    }
    // Historical evidence: no other live clock or break evidence of the Person lies inside the
    // closed session (it would be absorbed, N6).
    const absorbed = await tx.$queryRaw<{ id: string }[]>`
      SELECT x.id FROM attendance_events x, LATERAL attendance_event_effective(x.id) eff
      WHERE x.person_id = ${d.personId}::uuid AND x.supersedes_event_id IS NULL
        AND x.type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[])
        AND x.occurred_at BETWEEN ${new Date(s.start_at.getTime() - MAX_CORRECTION_MS)}::timestamptz
                              AND ${new Date(at.getTime() + MAX_CORRECTION_MS)}::timestamptz
        AND NOT (x.id = ANY(${sessionRoots(s, breaks)}::uuid[]))
        AND NOT eff.voided
        AND eff.effective_at > ${s.start_at}::timestamptz AND eff.effective_at <= ${at}::timestamptz
      LIMIT 1`;
    if (absorbed.length > 0) {
      throw chronology('Other recorded attendance of this Person lies before this time.');
    }

    const eventId = await this.insertPunch(c, 'CLOCK_OUT', at, null, []);
    // A32: the request is accepted before the clock-out auto-closes a break.
    await this.acceptRow(c, eventId);
    const startDate = dateOf(s.local_date);
    for (const b of breaks.filter((x) => x.end_at === null)) {
      await tx.$executeRaw`
        UPDATE session_breaks SET end_at = ${at}::timestamptz, end_event_id = ${eventId}::uuid,
               auto_closed = true, updated_at = ${now}::timestamptz
        WHERE id = ${b.id}::uuid`;
      await raiseException(tx, {
        personId: d.personId,
        type: 'BREAK_END_MISSING',
        localDate: startDate,
        sessionId: s.id,
        breakId: b.id,
        eventId,
        dedupe: `BREAK_END_MISSING:${b.id}`,
        details: {},
        now,
      });
    }
    await tx.$executeRaw`
      UPDATE timed_sessions SET status = 'CLOSED', end_at = ${at}::timestamptz,
             end_event_id = ${eventId}::uuid, version = version + 1, updated_at = ${now}::timestamptz
      WHERE id = ${s.id}::uuid`;
    const minutes = Math.floor((at.getTime() - s.start_at.getTime()) / 60_000);
    if (s.long_session_minutes !== null && minutes > s.long_session_minutes) {
      await raiseException(tx, {
        personId: d.personId,
        type: 'LONG_SESSION',
        localDate: startDate,
        sessionId: s.id,
        eventId,
        dedupe: `LONG_SESSION:${s.id}`,
        details: { durationMinutes: minutes, thresholdMinutes: s.long_session_minutes },
        now,
      });
    }
    // B-19 (D-2, R-1): the condition "the session is UNRESOLVED" no longer holds, so its OPEN
    // MISSING_CLOCK_OUT is resolved by the decider with the decision reason, audited here.
    const resolved = await tx.$queryRaw<{ id: string; local_date: Date; version: number }[]>`
      UPDATE attendance_exceptions x SET status = 'RESOLVED', resolved_by_id = ${c.auth.user.id}::uuid,
        resolution_reason = ${c.reason}, resolved_at = ${now}::timestamptz, version = x.version + 1,
        updated_at = ${now}::timestamptz
      WHERE x.session_id = ${s.id}::uuid AND x.type = 'MISSING_CLOCK_OUT' AND x.status = 'OPEN'
      RETURNING x.id, x.local_date, x.version`;
    try {
      for (const x of resolved.sort((a, b) => a.id.localeCompare(b.id))) {
        await this.audit.record(
          {
            action: 'attendance.exception.resolved',
            actor: { type: 'USER', userId: c.auth.user.id },
            subject: { type: 'attendance_exception', id: x.id },
            reason: c.reason,
            details: {
              type: 'MISSING_CLOCK_OUT',
              localDate: fromDbDate(x.local_date),
              previousStatus: 'OPEN',
              version: x.version,
              basis: 'correction_request_accepted',
              correctionRequestId: d.row.id,
            },
          },
          tx,
        );
      }
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
    return {
      resultEventId: eventId,
      voidedSessionId: null,
      sessionId: s.id,
      voidEventId: null,
      recoveredSessionId: null,
      carriedBreakIds: null,
      resolvedExceptionIds: resolved.map((x) => x.id).sort(),
      dates: [...datesBetween(startDate, localDate(at, d.tz))],
    };
  }

  // ------------------------------------------------------------------------------------------
  // MISSING_PUNCH CLOCK_IN (§3.6, B-18, D-18 i) and the combined operation (§14.3, C-1, C-2)
  // ------------------------------------------------------------------------------------------

  private async missingClockIn(
    c: AcceptCtx,
    at: Date,
    voidClockIn: AttendanceCorrectionAccept['voidClockIn'],
  ): Promise<Outcome> {
    const { tx, d, now } = c;
    const date = localDate(at, d.tz);

    // The combined operation's session S, started by the CLOCK_IN chain to void.
    let combined: {
      readonly session: SessionRow;
      readonly breaks: readonly BreakRow[];
      readonly rootId: string;
      readonly headId: string;
      readonly end: Orphan;
    } | null = null;
    if (voidClockIn) {
      const chain = await loadChain(tx, voidClockIn.eventId);
      if (!chain || chain.personId !== d.personId) {
        throw new AccessRefusal('NOT_FOUND', 'Attendance event not found.');
      }
      if (chain.rootId !== voidClockIn.eventId || chain.rootType !== 'CLOCK_IN' || chain.voided) {
        throw notApplicable('The event to void is not a live clock-in.');
      }
      const sRows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM timed_sessions
        WHERE start_event_id = ${chain.rootId}::uuid AND status <> 'VOID' FOR UPDATE`;
      if (sRows.length === 0) throw notApplicable('The clock-in to void starts no session.');
      const session = (await lockSession(tx, sRows[0]!.id))!;
      const breaks = await breaksOf(tx, session.id);
      await authorizeDates(tx, d.manage, d.personId, d.tz, [
        ...new Set([...rowDates(session, d.tz), date]),
      ]);
      if (session.version !== voidClockIn.sessionVersion) {
        throw new AppException('ATTENDANCE_CHANGED', {
          detail: 'This session has changed. Reload and try again.',
        });
      }
      if (session.status !== 'CLOSED' || !session.end_event_id || !session.end_at) {
        throw new AppException('ATTENDANCE_SESSION_OPEN', {
          detail: 'Only a closed session can be recovered this way.',
        });
      }
      // D-11: the accepted start lies within 24 hours of the clock-in it replaces.
      if (Math.abs(at.getTime() - chain.originalAt.getTime()) > MAX_CORRECTION_MS) {
        throw new AppException('CORRECTION_OUT_OF_RANGE', {
          detail: 'The new start must be within 24 hours of the clock-in it replaces.',
        });
      }
      const endEff = await effectiveOf(tx, [session.end_event_id]);
      combined = {
        session,
        breaks,
        rootId: chain.rootId,
        headId: chain.headId,
        end: { id: session.end_event_id, at: endEff.get(session.end_event_id)!.at },
      };
    }

    // The session rules and eligibility at the accepted instant, exactly as manual CLOCK_IN (B-18).
    const revisionIds = await manualEligibility(tx, d.personId, date, at);
    const rules = await sessionRules(tx, date);
    const maxMs = rules.maxSessionMinutes * 60_000;

    // The target: the single live orphan clock-out after the instant, within the maximum length.
    let target: Orphan;
    const orphans = await this.orphansAfter(tx, d.personId, at, maxMs);
    if (combined) {
      const o = combined.end;
      if (o.at.getTime() <= at.getTime()) {
        throw chronology('The new start must be before the session’s clock-out.');
      }
      if (o.at.getTime() - at.getTime() > maxMs) {
        throw new AppException('SESSION_MAX_EXCEEDED', {
          detail: 'The recovered session would be longer than its maximum length.',
        });
      }
      if (orphans.length > 0) {
        await this.searched(c, at, new Date(at.getTime() + maxMs));
        throw new AppException('ATTENDANCE_CORRECTION_AMBIGUOUS', {
          detail: 'Another clock-out without a clock-in could pair with this time.',
        });
      }
      target = o;
    } else {
      if (orphans.length !== 1) await this.searched(c, at, new Date(at.getTime() + maxMs));
      if (orphans.length === 0) {
        throw notApplicable('No clock-out without a clock-in follows this time.');
      }
      if (orphans.length > 1) {
        throw new AppException('ATTENDANCE_CORRECTION_AMBIGUOUS', {
          detail: 'More than one clock-out without a clock-in could pair with this time.',
        });
      }
      target = orphans[0]!;
    }
    const orphanSession = await tx.$queryRaw<
      { id: string; void_reason: string | null; breaks: number; start_date: Date; end_at: Date }[]
    >`
      SELECT t.id, t.void_reason, t.local_date AS start_date, t.end_at,
             (SELECT count(*)::int FROM session_breaks b WHERE b.session_id = t.id) AS breaks
      FROM timed_sessions t
      WHERE t.end_event_id = ${target.id}::uuid AND t.status = 'VOID'
      ORDER BY t.voided_at DESC NULLS LAST LIMIT 1`;
    // A standalone recovery's outcome depends on the prior voided session (C-2 below: refused
    // when it had breaks, accepted otherwise), so its dates are authorized too, refused or not.
    // The combined operation never applies C-2; its own session's dates were authorized above.
    const priorStart =
      !combined && orphanSession[0] ? fromDbDate(orphanSession[0].start_date) : null;
    await authorizeDates(tx, d.manage, d.personId, d.tz, [
      ...new Set([
        ...datesBetween(date, localDate(target.at, d.tz)),
        ...(priorStart && priorStart < date ? datesBetween(priorStart, date) : []),
      ]),
    ]);
    // C-2: the orphan's clock-in was voided together with its breaks (D-15); a session rebuilt
    // here would have no breaks and overstate worked time. The flag stays OPEN.
    const prior = orphanSession[0];
    if (!combined && prior && prior.void_reason === 'EVIDENCE_VOIDED' && prior.breaks > 0) {
      throw new AppException('RECOVERY_BREAKS_VOIDED', {
        detail:
          'The clock-in of this clock-out was voided together with its breaks. Accepting would leave out those breaks, so reject the request; the missing clock-in stays flagged.',
      });
    }

    if (combined) {
      // C-1: classification is derived from the evidence and these revisions; refuse rather than
      // reclassify any break as paid or unpaid.
      // The set is resolved at the new start the way S's set was first captured (a kiosk session
      // records its KIOSK-eligible revisions, a manual one its MANUAL-eligible ones), so only a
      // real revision change refuses. A session recovered by an earlier combined operation keeps
      // the set of the session it replaced, so its basis is found by following that provenance:
      // its start is an accepted request's result, written in the transaction that voided
      // (EVIDENCE_VOIDED) the session ending at the same clock-out.
      const [origin] = await tx.$queryRaw<{ source: string }[]>`
        WITH RECURSIVE back(start_event_id, end_event_id, depth) AS (
          SELECT ${combined.session.start_event_id}::uuid, ${combined.session.end_event_id}::uuid, 0
          UNION ALL
          SELECT v.start_event_id, v.end_event_id, b.depth + 1
          FROM back b
          JOIN attendance_events e ON e.id = b.start_event_id AND e.source = 'MANUAL'
          JOIN attendance_correction_requests q ON q.result_event_id = e.id AND q.status = 'ACCEPTED'
          JOIN timed_sessions v ON v.end_event_id = b.end_event_id AND v.status = 'VOID'
            AND v.void_reason = 'EVIDENCE_VOIDED'
          JOIN attendance_events ve ON ve.id = v.voided_by_event_id AND ve.created_xid = e.created_xid
          WHERE b.depth < 32)
        SELECT e.source::text AS source
        FROM back b JOIN attendance_events e ON e.id = b.start_event_id
        ORDER BY b.depth DESC LIMIT 1`;
      const resolved =
        origin?.source === 'KIOSK'
          ? await resolvedRevisions(tx, d.personId, date, at, 'KIOSK')
          : revisionIds;
      const same = (a: readonly string[], b: readonly string[]) =>
        a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
      if (
        rules.revisionId !== combined.session.session_rules_revision_id ||
        !same(resolved, combined.session.policy_revision_ids)
      ) {
        throw new AppException('ATTENDANCE_POLICY_CHANGED', {
          detail:
            'The attendance policy at the new start differs from the one this session was recorded under. Nothing was changed.',
        });
      }
      // Every live pair of S must lie in the recovered session: never dropped (§14.3 step 5).
      const eff = await effectiveOf(tx, sessionRoots(combined.session, combined.breaks));
      for (const b of combined.breaks) {
        const bs = eff.get(b.start_event_id)!;
        if (bs.voided || b.start_at.getTime() < at.getTime()) {
          throw chronology('A break of the session would fall before the new start.');
        }
      }
    }

    const eventId = uuid7(now.getTime());
    const plan: Plan = {
      status: 'CLOSED',
      localDate: date,
      startEventId: eventId,
      endEventId: target.id,
      unresolvedEventId: null,
      startAt: at,
      endAt: target.at,
      horizonAt: new Date(at.getTime() + maxMs),
      rulesRevisionId: rules.revisionId,
      maxMinutes: rules.maxSessionMinutes,
      longMinutes: rules.longSessionMinutes,
      // Combined: equal to S's set (C-1 above), recorded as S recorded it.
      policyRevisionIds: combined ? [...combined.session.policy_revision_ids] : revisionIds,
      breaks: (combined?.breaks ?? []).map((b) => ({
        startEventId: b.start_event_id,
        endEventId: b.end_event_id,
        startAt: b.start_at,
        endAt: b.end_at,
        autoClosed: b.auto_closed,
      })),
    };
    await assertFits(
      tx,
      d.personId,
      plan,
      combined ? [combined.session.id] : [],
      combined ? [combined.rootId] : [],
    );

    // Writes (§14.3 order).
    await enterReconstruction(tx);
    let voidEvent: { id: string; recordedDate: string } | null = null;
    const superseded: string[] = [];
    if (combined) {
      voidEvent = await appendChainEvent(tx, {
        personId: d.personId,
        supersedesId: combined.headId,
        type: 'VOID',
        voidScope: 'EVENT',
        actorUserId: c.auth.user.id,
        reason: c.reason,
        now,
      });
      await voidSession(tx, combined.session.id, 'EVIDENCE_VOIDED', voidEvent.id, now);
      superseded.push(
        ...(await supersedeSessionExceptions(tx, combined.session.id, 'EVIDENCE_VOIDED', now)),
      );
    }
    await this.insertPunch(c, 'CLOCK_IN', at, rules.revisionId, revisionIds, eventId);
    await this.acceptRow(c, eventId);
    const ids = await insertReconstructed(tx, d.personId, plan, null, now);
    superseded.push(...(await supersedeMissingClockIn(tx, target.id, 'EVIDENCE_CORRECTED', now)));
    const raised = await raiseReplacementExceptions(
      tx,
      d.personId,
      plan,
      ids,
      'CORRECTION_REQUEST_ACCEPTED',
      now,
    );
    const dates = new Set(sessionDates(plan, d.tz));
    if (combined) {
      for (const x of rowDates(combined.session, d.tz)) dates.add(x);
      dates.add(voidEvent!.recordedDate);
      try {
        await this.audit.record(
          {
            action: 'attendance.event.voided',
            actor: { type: 'USER', userId: c.auth.user.id },
            subject: { type: 'attendance_event', id: voidEvent!.id },
            reason: c.reason,
            details: {
              rootEventId: combined.rootId,
              rootType: 'CLOCK_IN',
              supersededEventId: combined.headId,
              voidScope: 'EVENT',
              voidedSpanId: combined.session.id,
              replacementSpanId: null,
              recoveredSpanId: ids.sessionId,
              combinedWithRequestId: d.row.id,
              carriedBreakCount: plan.breaks.length,
              breakPairsVoided: 0,
              supersededExceptionIds: superseded,
              raisedExceptionIds: raised,
              affectedDates: [...dates].sort(),
            },
          },
          tx,
        );
      } catch {
        throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
      }
    }
    return {
      resultEventId: eventId,
      voidedSessionId: combined?.session.id ?? null,
      sessionId: ids.sessionId,
      voidEventId: voidEvent?.id ?? null,
      recoveredSessionId: combined ? ids.sessionId : null,
      carriedBreakIds: combined ? ids.breakIds : null,
      resolvedExceptionIds: [],
      dates: [...dates],
    };
  }

  /** Live orphan clock-outs of the Person whose effective instant is in `(at, at + max]`. */
  /**
   * Review finding 3 (§3.3 R9): a refusal shaped by what a search found, or did not find, near the
   * accepted instant is given only to a caller covering every date that search could reach;
   * anyone else gets the audited `403`, whatever the evidence, so no refusal reveals evidence on
   * a date the caller does not cover. A successful acceptance is never refused by this.
   */
  private async searched(c: AcceptCtx, from: Date, to: Date): Promise<void> {
    const { tx, d } = c;
    await authorizeDates(tx, d.manage, d.personId, d.tz, [
      ...datesBetween(localDate(from, d.tz), localDate(to, d.tz)),
    ]);
  }

  private async orphansAfter(tx: Tx, personId: string, at: Date, maxMs: number): Promise<Orphan[]> {
    const hi = new Date(at.getTime() + maxMs);
    return tx.$queryRaw<Orphan[]>`
      SELECT x.id, eff.effective_at AS at
      FROM attendance_events x, LATERAL attendance_event_effective(x.id) eff
      WHERE x.person_id = ${personId}::uuid AND x.type = 'CLOCK_OUT' AND x.supersedes_event_id IS NULL
        AND x.occurred_at BETWEEN ${new Date(at.getTime() - MAX_CORRECTION_MS)}::timestamptz
                              AND ${new Date(hi.getTime() + MAX_CORRECTION_MS)}::timestamptz
        AND NOT eff.voided
        AND eff.effective_at > ${at}::timestamptz AND eff.effective_at <= ${hi}::timestamptz
        AND attendance_missing_clock_in_applies(x.id)
      ORDER BY eff.effective_at, x.id`;
  }

  // ------------------------------------------------------------------------------------------
  // MISSING_PUNCH BREAK_END (§3.6, B-18, N3)
  // ------------------------------------------------------------------------------------------

  private async missingBreakEnd(c: AcceptCtx, at: Date): Promise<Outcome> {
    const { tx, d, now } = c;
    const candidates = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM timed_sessions
      WHERE person_id = ${d.personId}::uuid AND status <> 'VOID'
        AND start_at <= ${at}::timestamptz AND coalesce(end_at, horizon_at) >= ${at}::timestamptz
      ORDER BY start_at FOR UPDATE`;
    if (candidates.length !== 1) {
      await this.searched(c, new Date(at.getTime() - SEARCH_MS), at);
    }
    if (candidates.length === 0) {
      throw notApplicable('No session of this Person holds this time.');
    }
    if (candidates.length > 1) {
      throw new AppException('ATTENDANCE_CORRECTION_AMBIGUOUS', {
        detail: 'More than one session holds this time.',
      });
    }
    const s = (await lockSession(tx, candidates[0]!.id))!;
    const breaks = await breaksOf(tx, s.id);
    await authorizeDates(tx, d.manage, d.personId, d.tz, [
      ...new Set([...rowDates(s, d.tz), localDate(at, d.tz)]),
    ]);
    if (s.status === 'OPEN') {
      throw new AppException('ATTENDANCE_SESSION_OPEN', {
        detail: 'This break belongs to an open session. End the break or the session first.',
      });
    }
    const cover = s.end_at ?? s.horizon_at;
    const brk = breaks.find(
      (b) =>
        b.start_at.getTime() <= at.getTime() &&
        (b.end_at === null || b.auto_closed) &&
        at.getTime() <= (b.end_at ?? cover).getTime(),
    );
    if (!brk) {
      throw notApplicable('No break without its own end holds this time.');
    }
    const eventId = uuid7(now.getTime());
    const before = await effectiveOf(tx, sessionRoots(s, breaks));
    const plan = await planReplacement(tx, s, breaks, before, d.tz, {
      breakId: brk.id,
      eventId,
      at,
    });
    await assertFits(tx, d.personId, plan, [s.id], []);

    await this.insertPunch(c, 'BREAK_END', at, null, [], eventId);
    await this.acceptRow(c, eventId);
    await enterReconstruction(tx);
    await voidSession(tx, s.id, 'EVIDENCE_CORRECTED', eventId, now);
    const ids = await insertReconstructed(tx, d.personId, plan, s.id, now);
    await supersedeSessionExceptions(tx, s.id, 'EVIDENCE_CORRECTED', now);
    await raiseReplacementExceptions(tx, d.personId, plan, ids, 'CORRECTION_REQUEST_ACCEPTED', now);
    return {
      resultEventId: eventId,
      voidedSessionId: s.id,
      sessionId: ids.sessionId,
      voidEventId: null,
      recoveredSessionId: null,
      carriedBreakIds: null,
      resolvedExceptionIds: [],
      dates: [...new Set([...rowDates(s, d.tz), ...sessionDates(plan, d.tz)])],
    };
  }

  // ------------------------------------------------------------------------------------------
  // Shared writes
  // ------------------------------------------------------------------------------------------

  /** The decider's MANUAL evidence at the requested instant (bound to the request, AI30). */
  private async insertPunch(
    c: AcceptCtx,
    type: 'CLOCK_IN' | 'CLOCK_OUT' | 'BREAK_END',
    at: Date,
    rulesRevisionId: string | null,
    revisionIds: readonly string[],
    id: string = uuid7(c.now.getTime()),
  ): Promise<string> {
    await c.tx.$executeRaw`
      INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
        actor_user_id, reason, session_rules_revision_id, policy_revision_ids)
      VALUES (${id}::uuid, ${c.d.personId}::uuid, ${type}::attendance_event_type, 'MANUAL',
              ${at}::timestamptz, ${c.now}::timestamptz, ${localDate(at, c.d.tz)}::date,
              ${c.auth.user.id}::uuid, ${c.reason}, ${rulesRevisionId}::uuid,
              ${[...revisionIds]}::uuid[])`;
    return id;
  }

  private async acceptRow(c: AcceptCtx, resultEventId: string): Promise<void> {
    const rows = await c.tx.$queryRaw<RequestRow[]>`
      UPDATE attendance_correction_requests r SET status = 'ACCEPTED',
        decided_by_id = ${c.auth.user.id}::uuid, decision_reason = ${c.reason},
        decided_at = ${c.now}::timestamptz, result_event_id = ${resultEventId}::uuid,
        version = r.version + 1, updated_at = ${c.now}::timestamptz
      WHERE r.id = ${c.d.row.id}::uuid RETURNING ${COLUMNS}`;
    c.accepted = rows[0]!;
  }

  /** Recompute requests (D-12), the acceptance audit and the protected-view audit; the response. */
  private async finish(c: AcceptCtx, o: Outcome): Promise<Response> {
    const { tx, d, now } = c;
    const accepted = c.accepted;
    if (!accepted) throw new Error('request not accepted');
    const dates = new Set(o.dates);
    dates.add(localDate(now, d.tz));
    const sorted = [...dates].sort();
    await requestRecompute(tx, {
      personId: d.personId,
      dates: sorted,
      eventId: o.resultEventId,
      now,
    });
    try {
      await this.audit.record(
        {
          action: 'attendance.correction_request.accepted',
          actor: { type: 'USER', userId: c.auth.user.id },
          subject: { type: 'attendance_correction_request', id: d.row.id },
          reason: c.reason,
          details: {
            kind: d.row.kind,
            localDate: fromDbDate(d.row.local_date),
            version: accepted.version,
            resultEventId: o.resultEventId,
            // Audit redaction treats any key containing "session" as a secret: neutral names.
            voidedSpanId: o.voidedSessionId,
            resultSpanId: o.sessionId,
            voidEventId: o.voidEventId,
            recoveredSpanId: o.recoveredSessionId,
            ...(o.carriedBreakIds ? { carriedBreakIds: [...o.carriedBreakIds] } : {}),
            resolvedExceptionIds: [...o.resolvedExceptionIds],
            affectedDates: sorted,
          },
        },
        tx,
      );
      // §5.5: accepting releases the request of an age-protected Person (as reject, §0r item 2).
      const prot = await tx.$queryRaw<{ protected: boolean }[]>`
        SELECT ${protectedPersonSql(Prisma.sql`${d.personId}::uuid`, d.today)} AS protected`;
      if (prot[0]?.protected === true) {
        await this.audit.record(
          {
            action: 'attendance.correction_request.protected_viewed',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: c.auth.user.id },
            subject: { type: 'person', id: d.personId },
            details: { view: 'attendance_correction_requests', operation: 'accept', items: 1 },
          },
          tx,
        );
      }
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
    return {
      request: toRequest(accepted, false),
      resultEventId: o.resultEventId,
      voidedSessionId: o.voidedSessionId,
      sessionId: o.sessionId,
      voidEventId: o.voidEventId,
      recoveredSessionId: o.recoveredSessionId,
      carriedBreakCount: o.carriedBreakIds ? o.carriedBreakIds.length : null,
    };
  }
}

interface AcceptCtx {
  readonly tx: Tx;
  readonly auth: AuthContext;
  readonly d: Decision;
  readonly now: Date;
  readonly reason: string;
  accepted?: RequestRow;
}
