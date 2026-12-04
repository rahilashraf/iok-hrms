import { Injectable, Logger } from '@nestjs/common';
import {
  KIOSK_ROUTES,
  type KioskAction,
  type KioskAttendanceState,
  type KioskCaptureAction,
  type KioskCaptureRequest,
  type KioskCaptureResponse,
  kioskCaptureResponseSchema,
  type KioskPresenceResult,
} from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { localDate } from '../common/local-date.js';
import {
  datesBetween,
  loadPolicyFacts,
  organizationRevisionFromFacts,
} from '../attendance/policy-resolution.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  type AttendanceSnapshot,
  loadAttendanceState,
  NO_ATTENDANCE_STATE,
  type OpenBreakRow,
  type OpenSessionRow,
} from '../kiosk/attendance-state.js';
import { secretHash, sha256 } from '../kiosk/kiosk-crypto.js';
import type { DeviceContext } from '../kiosk/kiosk-device-auth.js';
import { KioskDeviceAuth } from '../kiosk/kiosk-device-auth.js';
import { kioskEligibility } from '../kiosk/kiosk-eligibility.js';
import { KioskIdentifyService } from '../kiosk/kiosk-identify.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { requestRecompute } from '../attendance/recompute-requests.js';
import { raiseException, type RaisedExceptionType } from '../attendance/attendance-exceptions.js';
import {
  liveConfirmations,
  PRESENCE_FINGERPRINT_VERSION,
  presenceResponsibility,
  withinWindow,
} from '../attendance-presence/presence-responsibilities.js';

type Tx = Prisma.TransactionClient;

/** Advisory-lock class for device-scoped kiosk idempotency keys (CONCURRENCY §3 (2)). */
const CAPTURE_IDEMPOTENCY_LOCK_CLASS = 7_411;
/** P4-D24: kiosk request keys are replayable for 24 hours. */
const REQUEST_KEY_TTL_MS = 24 * 3_600_000;

type EventType =
  'CLOCK_IN' | 'CLOCK_OUT' | 'BREAK_START' | 'BREAK_END' | 'SESSION_ABANDONED' | 'PRESENCE_CONFIRM';
type ExceptionType = RaisedExceptionType;

/** Default severities (ARCHITECTURE §8, P4-D16). */

const MESSAGES: Record<KioskCaptureAction, string> = {
  CLOCK_IN: 'Clocked in.',
  CLOCK_OUT: 'Clocked out.',
  BREAK_START: 'Break started.',
  BREAK_END: 'Break ended.',
  RECORD_ORPHAN_CLOCK_OUT: 'Clock-out recorded for review.',
  START_NEW_AFTER_STALE: 'Clocked in. Your earlier session was recorded for review.',
  PRESENCE_CONFIRM: 'Confirmed.',
};

/** The device-permitted category each action needs (KIOSK-SECURITY §2.1). */
const CATEGORY: Record<KioskCaptureAction, KioskAction> = {
  CLOCK_IN: 'CLOCK',
  CLOCK_OUT: 'CLOCK',
  RECORD_ORPHAN_CLOCK_OUT: 'CLOCK',
  START_NEW_AFTER_STALE: 'CLOCK',
  BREAK_START: 'BREAK',
  BREAK_END: 'BREAK',
  PRESENCE_CONFIRM: 'PRESENCE',
};

interface CaptureContext {
  readonly tx: Tx;
  readonly ctx: DeviceContext;
  readonly personId: string;
  readonly now: Date;
  readonly today: string;
  readonly tz: string;
  readonly body: KioskCaptureRequest;
  readonly requestHash: Buffer;
  readonly revisionIds: readonly string[];
  /** Batch 4.4: the PRESENCE policy revisions in force (unscheduled presence, 4.4-Q6). */
  readonly presenceRevisionIds: readonly string[];
  readonly dates: Set<string>;
  /** Batch 4.4: the recorded presence confirmation, reported in the response. */
  presence?: KioskPresenceResult;
  /** Set once the first event of this request has checked the Person's evidence order. */
  ordered: boolean;
  /** Session rules read before the Person lock for the date then current (shorter lock hold). */
  readonly prefetched: PrefetchedRules | null;
  /** O1: the organization row read before the Person lock (id and time zone). */
  readonly organization: { readonly id: string | null; readonly tz: string | null };
}

type PrefetchedRules =
  | { readonly date: string; readonly rules: SessionRules }
  | { readonly date: string; readonly error: SessionRulesUnavailable };

export interface CaptureOutcome {
  readonly status: number;
  readonly body: KioskCaptureResponse;
  readonly replayed: boolean;
}

/** Thrown inside the transaction for SESSION_RULES_UNAVAILABLE; diagnosed after the rollback. */
class SessionRulesUnavailable extends Error {
  constructor(readonly diagnostic: Record<string, string>) {
    super('session rules unavailable');
  }
}

function refused(
  code:
    | 'ALREADY_CLOCKED_IN'
    | 'NOT_CLOCKED_IN'
    | 'BREAK_ALREADY_OPEN'
    | 'NO_OPEN_BREAK'
    | 'NO_STALE_SESSION'
    | 'SESSION_MAX_EXCEEDED',
  detail: string,
  state: KioskAttendanceState,
): AppException {
  return new AppException(code, { detail, schedule: { attendanceState: state } });
}

function notPermitted(): AppException {
  return new AppException('ACTION_NOT_PERMITTED', {
    detail: 'This action is not available for you on this kiosk.',
  });
}

const iso = (d: Date) => d.toISOString();
/** Batch 4.4: no current kiosk eligibility is consulted for a scheduled presence confirmation. */
const NO_KIOSK_ELIGIBILITY = Object.freeze({
  eligible: false,
  policyActions: [] as KioskAction[],
  revisionIds: [] as string[],
  presenceRevisionIds: [] as string[],
});
const dateOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Kiosk attendance capture (Phase 4, Batch 4.3A; ARCHITECTURE §2–§5 and §8; CONCURRENCY §3–§5;
 * KIOSK-SECURITY §4.5–§4.6; OPEN-DECISIONS §0f).
 *
 * Order (4.3-Q2, CONCURRENCY §5):
 * 1. the device signature and single-use nonce, with the interaction token bound by its digest
 *    (signed text V2, `authenticateWithInteraction`) and the JSON body (with its idempotency key)
 *    bound by the raw-body hash — the caller has done this before `capture` runs;
 * 2. in ONE transaction: the device-scoped idempotency key (advisory lock), whose committed
 *    response is replayed unchanged (no token check, nothing written, no action consumed) or
 *    refused when it was used for a different request (the token digest is part of the request);
 * 3. the device row `FOR SHARE` (still ACTIVE, same credential version — revocation, suspension
 *    and rotation refuse here), then the Person row `FOR UPDATE` (the attendance serialization
 *    point), then the interaction token `FOR UPDATE` (expiry, actions left, device, PIN version,
 *    suspension), then the Person's open session and break `FOR UPDATE`;
 * 4. the action's own checks and its state transition: events (server time only), session,
 *    break, capture-time exceptions, recompute requests for every affected Person-day;
 * 5. one interaction action consumed, the response stored for replay, a DEVICE audit row;
 * 6. commit; the response is returned only after the commit.
 *
 * A refused action rolls everything back: no evidence, no request, no token action, no stored
 * response. Untrusted client time is stored for diagnostics only.
 */
@Injectable()
export class AttendanceCaptureService {
  private readonly logger = new Logger('AttendanceCapture');

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly deviceAuth: KioskDeviceAuth,
    private readonly identify: KioskIdentifyService,
    private readonly audit: AuditService,
  ) {}

  async capture(
    ctx: DeviceContext,
    interactionToken: string,
    body: KioskCaptureRequest,
  ): Promise<CaptureOutcome> {
    // The arrival instant, used only for the stored-key expiry check (before any wait).
    const arrived = this.clock.now();
    const tokenHash = secretHash(interactionToken);
    if (!tokenHash) {
      throw new AppException('INTERACTION_EXPIRED', {
        detail: 'This interaction has ended. Enter your number and PIN again.',
      });
    }
    const scope = `device:${ctx.deviceId}`;
    // The request as signed: route, every body field and the interaction token's identity.
    // Batch 4.4: a presence confirmation also binds its occurrence (or null, unscheduled); the
    // fingerprint of every other action is unchanged, so earlier stored keys still replay.
    const requestHash = sha256(
      JSON.stringify([
        KIOSK_ROUTES.actions,
        body.idempotencyKey,
        body.action,
        body.clientTime ?? null,
        body.declaredAssignmentId ?? null,
        tokenHash.toString('hex'),
        ...(body.action === 'PRESENCE_CONFIRM' ? [body.occurrenceId ?? null] : []),
      ]),
    );
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CAPTURE_IDEMPOTENCY_LOCK_CLASS}::int,
                                 hashtext(${`${scope}:${body.idempotencyKey}`}))`;
          const stored = await tx.$queryRaw<
            {
              request_hash: Uint8Array;
              response_status: number;
              response_body: unknown;
              expires_at: Date;
            }[]
          >`
            SELECT request_hash, response_status, response_body, expires_at
            FROM attendance_request_keys WHERE scope = ${scope} AND key = ${body.idempotencyKey}::uuid`;
          const previous = stored[0];
          if (!previous) {
            // Batch 4.3B: the stored key may have been removed by the short-lived-data cleanup
            // (24 h, P4-D24) while immutable evidence still carries it. Such a key stays expired
            // (the existing 409 contract), never a second use of the same key.
            const used = await tx.$queryRaw<{ n: number }[]>`
              SELECT 1 AS n FROM attendance_events
              WHERE idempotency_scope = ${scope} AND idempotency_key = ${body.idempotencyKey}::uuid
              LIMIT 1`;
            if (used.length > 0) {
              throw new AppException('CONFLICT', {
                detail: 'This idempotency key has expired. Use a new key.',
              });
            }
          }
          if (previous) {
            if (previous.expires_at.getTime() <= arrived.getTime()) {
              throw new AppException('CONFLICT', {
                detail: 'This idempotency key has expired. Use a new key.',
              });
            }
            if (!Buffer.from(previous.request_hash).equals(requestHash)) {
              throw new AppException('CONFLICT', {
                detail: 'This idempotency key was already used for a different request.',
              });
            }
            return {
              status: previous.response_status,
              body: kioskCaptureResponseSchema.parse(previous.response_body),
              replayed: true,
            };
          }

          const device = await this.deviceAuth.lockDevice(tx, ctx);
          // The token names its Person; the Person is locked before the token row (CONCURRENCY §3).
          const holder = await tx.$queryRaw<{ person_id: string }[]>`
            SELECT person_id FROM kiosk_interaction_tokens
            WHERE token_hash = ${tokenHash} AND device_id = ${ctx.deviceId}::uuid`;
          const personId = holder[0]?.person_id;
          if (!personId) {
            throw new AppException('INTERACTION_EXPIRED', {
              detail: 'This interaction has ended. Enter your number and PIN again.',
            });
          }
          // The organization time zone is read before the Person lock (shorter lock hold).
          // Kiosk capture performance remediation (O1): with its id, so a presence confirmation
          // reuses this row for its policy facts instead of reading it again under the lock. The
          // singleton's id and time zone change only through a reviewed migration (its guard
          // triggers refuse any other update, insert or delete; no application path sets the
          // migration override), and the capture now uses this one row for both its local date
          // and the policy facts. `timezone` is NOT NULL; with no row, both fall back to
          // America/Toronto as before.
          const org = await tx.$queryRaw<{ id: string; tz: string }[]>`
            SELECT id, timezone AS tz FROM organizations LIMIT 1`;
          const tz = org[0]?.tz ?? 'America/Toronto';
          const organization = { id: org[0]?.id ?? null, tz: org[0]?.tz ?? null };
          // Session rules are organization policy, not serialized by the Person lock: read them
          // now for the actions that open a session; reused only if the local date is unchanged.
          let prefetched: PrefetchedRules | null = null;
          if (body.action === 'CLOCK_IN' || body.action === 'START_NEW_AFTER_STALE') {
            const date = localDate(this.clock.now(), tz);
            try {
              prefetched = { date, rules: await this.sessionRules(tx, date) };
            } catch (error) {
              if (!(error instanceof SessionRulesUnavailable)) throw error;
              prefetched = { date, error };
            }
          }
          // FOR NO KEY UPDATE (review M2): serializes capture against capture, PIN reset, Phase 2
          // assignment changes and publication (all FOR UPDATE / NO KEY UPDATE), but not against the
          // FOR KEY SHARE that inserting a token or attempt row for this Person takes, so a
          // concurrent identification of the same Person cannot deadlock with this capture.
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
          // Review M1: the evidence instant is read only now, under the Person lock, so a request
          // that waited can never record an instant before evidence committed while it waited
          // (the first evidence write also checks it, see insertEvent).
          const now = this.clock.now();
          const interaction = await this.identify.validateInteraction(tx, ctx, interactionToken);
          if (interaction.personId !== personId) {
            throw new AppException('INTERACTION_EXPIRED', {
              detail: 'This interaction has ended. Enter your number and PIN again.',
            });
          }
          if (!device.permittedActions.includes(CATEGORY[body.action])) throw notPermitted();

          const today = localDate(now, tz);
          // Batch 4.4: a presence confirmation never touches (or locks) a timed session or break.
          const presenceOnly = body.action === 'PRESENCE_CONFIRM';
          const snapshot = await loadAttendanceState(tx, personId, now, today, {
            lock: !presenceOnly,
          });
          // Batch 4.4: a scheduled presence confirmation is authorized by the occurrence's own
          // historical policy (re-derived below), not by today's kiosk eligibility, so that read
          // is skipped under the Person lock (CONCURRENCY §6 lock-hold budget).
          const scheduledPresence = presenceOnly && (body.occurrenceId ?? null) !== null;
          const eligibility = scheduledPresence
            ? NO_KIOSK_ELIGIBILITY
            : await kioskEligibility(tx, personId, now, tz);
          await this.checkDeclaration(tx, personId, today, body.declaredAssignmentId ?? null, {
            // Review L5: closing an open session is never blocked by an assignment that ended.
            closing: body.action === 'CLOCK_OUT' || body.action === 'BREAK_END',
          });
          const c: CaptureContext = {
            tx,
            ctx,
            personId,
            now,
            today,
            tz,
            body,
            requestHash,
            revisionIds: eligibility.revisionIds,
            presenceRevisionIds: eligibility.presenceRevisionIds,
            dates: new Set<string>(),
            ordered: false,
            prefetched,
            organization,
          };
          const allows = (a: KioskAction) =>
            eligibility.eligible && eligibility.policyActions.includes(a);
          const eventId = await this.apply(c, snapshot, allows);

          // Batch 4.3B (4.3B-D7): a new input advances the pending Person-day's physical generation.
          await requestRecompute(tx, { personId, dates: c.dates, eventId, now });
          await this.identify.consumeInteractionAction(tx, interaction);

          // A presence confirmation never changes timed state: the state read above is current.
          const after = presenceOnly
            ? snapshot
            : await loadAttendanceState(tx, personId, now, today, { lock: false });
          const response: KioskCaptureResponse = {
            result: 'RECORDED',
            action: body.action,
            eventId,
            recordedAt: iso(now),
            state: after.state,
            message: MESSAGES[body.action],
            ...(c.presence ? { presence: c.presence } : {}),
          };
          await tx.$executeRaw`
            INSERT INTO attendance_request_keys (scope, key, device_id, request_hash, response_status,
                                                 response_body, created_at, expires_at)
            VALUES (${scope}, ${body.idempotencyKey}::uuid, ${ctx.deviceId}::uuid, ${requestHash}, 201,
                    ${JSON.stringify(response)}::jsonb, ${now}::timestamptz,
                    ${new Date(now.getTime() + REQUEST_KEY_TTL_MS)}::timestamptz)`;
          await this.audit.record(
            {
              action: 'attendance.event.captured',
              actor: { type: 'DEVICE', deviceId: ctx.deviceId },
              subject: { type: 'attendance_event', id: eventId },
              details: {
                captureAction: body.action,
                networkUnexpected: ctx.networkUnexpected,
                ...(c.presence
                  ? {
                      presenceStatus: c.presence.status,
                      presenceScheduled: c.presence.occurrenceId !== null,
                    }
                  : {}),
              },
            },
            tx,
          );
          return { status: 201, body: response, replayed: false };
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (error) {
      if (error instanceof SessionRulesUnavailable) {
        await this.diagnoseSessionRules(ctx, error.diagnostic);
        throw new AppException('SESSION_RULES_UNAVAILABLE', {
          detail: 'Clocking in is not available right now. Please tell your supervisor.',
        });
      }
      throw error;
    }
  }

  /** P4-D15: a declaration must be one of the Person's own assignments in effect today. */
  private async checkDeclaration(
    tx: Tx,
    personId: string,
    today: string,
    assignmentId: string | null,
    options: { readonly closing: boolean },
  ): Promise<void> {
    if (assignmentId === null) return;
    if (options.closing) {
      // Still the Person's own, not cancelled, assignment (never another Person's), whatever its dates.
      const own = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM assignments WHERE id = ${assignmentId}::uuid AND person_id = ${personId}::uuid
          AND status = 'ACTIVE'`;
      if (own.length > 0) return;
    }
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM assignments a
      WHERE a.id = ${assignmentId}::uuid AND a.person_id = ${personId}::uuid AND a.status = 'ACTIVE'
        AND a.start_date <= ${today}::date AND (a.end_date IS NULL OR a.end_date >= ${today}::date)`;
    if (rows.length === 0) {
      throw new AppException('VALIDATION_FAILED', {
        errors: [
          {
            location: 'body',
            path: 'declaredAssignmentId',
            code: 'invalid',
            message: 'is not one of your current assignments',
          },
        ],
      });
    }
  }

  /** Applies one action; returns the id of the event the response reports. */
  private async apply(
    c: CaptureContext,
    snapshot: AttendanceSnapshot,
    allows: (a: KioskAction) => boolean,
  ): Promise<string> {
    const { session, openBreak, state } = snapshot;
    switch (c.body.action) {
      case 'PRESENCE_CONFIRM':
        return this.confirmPresence(c, state, allows);
      case 'CLOCK_IN': {
        if (session) {
          throw refused('ALREADY_CLOCKED_IN', 'You are already clocked in.', state);
        }
        if (!allows('CLOCK')) throw notPermitted();
        return this.openSession(c, 'CLOCK_IN');
      }

      case 'START_NEW_AFTER_STALE': {
        if (!session || !state.stale) {
          throw refused(
            'NO_STALE_SESSION',
            'There is no earlier session to replace.',
            session ? state : NO_ATTENDANCE_STATE,
          );
        }
        if (!allows('CLOCK')) throw notPermitted();
        // Fail closed before anything is written (4.3-Q3).
        const rules = await this.rulesFor(c);
        // 4.3-Q7: horizon = min(new clock-in, start + maximum), strictly after the start.
        const horizon = new Date(Math.min(c.now.getTime(), session.horizon_at.getTime()));
        if (horizon.getTime() <= session.start_at.getTime()) {
          throw refused('ALREADY_CLOCKED_IN', 'You clocked in just now.', state);
        }
        const abandoned = await this.insertEvent(c, 'SESSION_ABANDONED', { primary: false });
        await c.tx.$executeRaw`
          UPDATE timed_sessions SET status = 'UNRESOLVED', unresolved_event_id = ${abandoned}::uuid,
                 horizon_at = ${horizon}::timestamptz, version = version + 1,
                 updated_at = ${c.now}::timestamptz
          WHERE id = ${session.id}::uuid`;
        await this.raise(c, 'MISSING_CLOCK_OUT', {
          localDate: dateOf(session.local_date),
          sessionId: session.id,
          eventId: abandoned,
          dedupe: `MISSING_CLOCK_OUT:${session.id}:${iso(horizon)}`,
          details: { cause: 'NEW_SESSION_STARTED' },
        });
        // Review M3: an open break of the abandoned session is flagged (no end is invented).
        if (openBreak) {
          await this.raise(c, 'BREAK_END_MISSING', {
            localDate: dateOf(session.local_date),
            sessionId: session.id,
            breakId: openBreak.id,
            eventId: abandoned,
            dedupe: `BREAK_END_MISSING:${openBreak.id}`,
            details: { cause: 'SESSION_ABANDONED' },
          });
        }
        this.touchSession(c, session, horizon);
        return this.openSession(c, 'START_NEW_AFTER_STALE', rules);
      }

      case 'CLOCK_OUT': {
        if (!session) {
          throw refused('NOT_CLOCKED_IN', 'You are not clocked in.', state);
        }
        if (!state.clockOutAllowed) {
          throw refused(
            'SESSION_MAX_EXCEEDED',
            'This session is longer than allowed. Start a new session; a supervisor will review it.',
            state,
          );
        }
        // KIOSK-SECURITY §4.6 / 4.3-Q3: closing an open session never depends on current policy.
        const eventId = await this.insertEvent(c, 'CLOCK_OUT', { primary: true });
        if (openBreak) await this.autoCloseBreak(c, session, openBreak, eventId);
        await c.tx.$executeRaw`
          UPDATE timed_sessions SET status = 'CLOSED', end_at = ${c.now}::timestamptz,
                 end_event_id = ${eventId}::uuid, version = version + 1, updated_at = ${c.now}::timestamptz
          WHERE id = ${session.id}::uuid`;
        const minutes = Math.floor((c.now.getTime() - session.start_at.getTime()) / 60_000);
        if (session.long_session_minutes !== null && minutes > session.long_session_minutes) {
          await this.raise(c, 'LONG_SESSION', {
            localDate: dateOf(session.local_date),
            sessionId: session.id,
            eventId,
            dedupe: `LONG_SESSION:${session.id}`,
            details: { durationMinutes: minutes, thresholdMinutes: session.long_session_minutes },
          });
        }
        this.touchSession(c, session, c.now);
        await this.flagNetwork(c, eventId);
        return eventId;
      }

      case 'RECORD_ORPHAN_CLOCK_OUT': {
        if (session) {
          throw refused('ALREADY_CLOCKED_IN', 'You are clocked in: clock out instead.', state);
        }
        if (!allows('CLOCK')) throw notPermitted();
        const eventId = await this.insertEvent(c, 'CLOCK_OUT', { primary: true });
        await this.raise(c, 'MISSING_CLOCK_IN', {
          localDate: c.today,
          eventId,
          dedupe: `MISSING_CLOCK_IN:${eventId}`,
          details: {},
        });
        c.dates.add(c.today);
        await this.flagNetwork(c, eventId);
        return eventId;
      }

      case 'BREAK_START': {
        if (!session) throw refused('NOT_CLOCKED_IN', 'You are not clocked in.', state);
        // Review L1: a break must start strictly before the session's horizon.
        if (!state.clockOutAllowed || c.now.getTime() >= session.horizon_at.getTime()) {
          throw refused('SESSION_MAX_EXCEEDED', 'This session is longer than allowed.', state);
        }
        if (openBreak)
          throw refused('BREAK_ALREADY_OPEN', 'Your break has already started.', state);
        if (!allows('BREAK')) throw notPermitted();
        const eventId = await this.insertEvent(c, 'BREAK_START', { primary: true });
        await c.tx.$executeRaw`
          INSERT INTO session_breaks (id, session_id, person_id, start_event_id, start_at,
                                      created_at, updated_at)
          VALUES (${uuid7(c.now.getTime())}::uuid, ${session.id}::uuid, ${c.personId}::uuid,
                  ${eventId}::uuid, ${c.now}::timestamptz, ${c.now}::timestamptz, ${c.now}::timestamptz)`;
        this.touchSession(c, session, c.now);
        await this.flagNetwork(c, eventId);
        return eventId;
      }

      case 'BREAK_END': {
        if (!session) throw refused('NOT_CLOCKED_IN', 'You are not clocked in.', state);
        if (!openBreak) throw refused('NO_OPEN_BREAK', 'You are not on a break.', state);
        if (!state.clockOutAllowed) {
          throw refused('SESSION_MAX_EXCEEDED', 'This session is longer than allowed.', state);
        }
        const eventId = await this.insertEvent(c, 'BREAK_END', { primary: true });
        await c.tx.$executeRaw`
          UPDATE session_breaks SET end_at = ${c.now}::timestamptz, end_event_id = ${eventId}::uuid,
                 updated_at = ${c.now}::timestamptz
          WHERE id = ${openBreak.id}::uuid`;
        this.touchSession(c, session, c.now);
        await this.flagNetwork(c, eventId);
        return eventId;
      }
    }
  }

  /** CLOCK_IN (or the second half of START_NEW_AFTER_STALE): one new physical session. */
  private async openSession(
    c: CaptureContext,
    action: 'CLOCK_IN' | 'START_NEW_AFTER_STALE',
    known?: SessionRules,
  ): Promise<string> {
    const rules = known ?? (await this.rulesFor(c));
    const eventId = await this.insertEvent(c, 'CLOCK_IN', {
      primary: action === 'CLOCK_IN' || action === 'START_NEW_AFTER_STALE',
      sessionRulesRevisionId: rules.revisionId,
    });
    const horizon = new Date(c.now.getTime() + rules.maxSessionMinutes * 60_000);
    await c.tx.$executeRaw`
      INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at,
                                  session_rules_revision_id, max_session_minutes, long_session_minutes,
                                  policy_revision_ids, created_at, updated_at)
      VALUES (${uuid7(c.now.getTime())}::uuid, ${c.personId}::uuid, ${c.today}::date, ${eventId}::uuid,
              ${c.now}::timestamptz, ${horizon}::timestamptz, ${rules.revisionId}::uuid,
              ${rules.maxSessionMinutes}, ${rules.longSessionMinutes},
              ${[...c.revisionIds]}::uuid[], ${c.now}::timestamptz, ${c.now}::timestamptz)`;
    c.dates.add(c.today);
    await this.flagNetwork(c, eventId);
    return eventId;
  }

  /**
   * P4-D29 / 4.3-Q3: the session rules of a NEW session come only from the ORGANIZATION policy
   * revision in force on the start date. Missing, conflicting or rule-less: fail closed.
   */
  private async sessionRules(tx: Tx, today: string): Promise<SessionRules> {
    const facts = await loadPolicyFacts(tx, { assignmentIds: [], from: today, to: today });
    const outcome = organizationRevisionFromFacts(facts, today);
    if (!outcome.ok || !outcome.revision) {
      throw new SessionRulesUnavailable({
        cause: outcome.failure?.diagnostic?.cause ?? outcome.failure?.code ?? 'UNRESOLVED',
        date: today,
      });
    }
    const session = outcome.revision.rules.session;
    if (!session) {
      throw new SessionRulesUnavailable({
        cause: 'NO_SESSION_RULES',
        date: today,
        revisionId: outcome.revision.id,
      });
    }
    return {
      revisionId: outcome.revision.id,
      maxSessionMinutes: session.maxSessionMinutes,
      longSessionMinutes: session.longSessionMinutes,
    };
  }

  /** The session rules for the capture date: the prefetched result when the date is unchanged. */
  private async rulesFor(c: CaptureContext): Promise<SessionRules> {
    const p = c.prefetched;
    if (p && p.date === c.today) {
      if ('error' in p) throw p.error;
      return p.rules;
    }
    return this.sessionRules(c.tx, c.today);
  }

  /** Every Person-day the session touches between its start and `until` (overnight closure). */
  private touchSession(c: CaptureContext, session: OpenSessionRow, until: Date): void {
    const until_ = localDate(until, c.tz);
    for (const date of datesBetween(dateOf(session.local_date), until_)) c.dates.add(date);
  }

  private async autoCloseBreak(
    c: CaptureContext,
    session: OpenSessionRow,
    openBreak: OpenBreakRow,
    clockOutEventId: string,
  ): Promise<void> {
    await c.tx.$executeRaw`
      UPDATE session_breaks SET end_at = ${c.now}::timestamptz, end_event_id = ${clockOutEventId}::uuid,
             auto_closed = true, updated_at = ${c.now}::timestamptz
      WHERE id = ${openBreak.id}::uuid`;
    await this.raise(c, 'BREAK_END_MISSING', {
      localDate: dateOf(session.local_date),
      sessionId: session.id,
      breakId: openBreak.id,
      eventId: clockOutEventId,
      dedupe: `BREAK_END_MISSING:${openBreak.id}`,
      details: {},
    });
  }

  /**
   * Batch 4.4: PRESENCE_CONFIRM (ARCHITECTURE §6; 4.4-Q1..Q7). Under the Person lock, after the
   * interaction token was validated; independent of timed attendance (no session or break is
   * read for update, changed or created, and no duration is recorded).
   *
   * - **Scheduled** (`occurrenceId`): the occurrence must be the Person's own eligible published
   *   PRESENCE responsibility, re-derived now from published state (holder minus published
   *   releases, or the substitute's published confirmed coverage) and resolved under the
   *   assignment's historical policy; otherwise `409 OCCURRENCE_NOT_ELIGIBLE`, without saying
   *   why. A live confirmation gives `409 ALREADY_CONFIRMED` and nothing is written. Inside the
   *   window CONFIRMED; outside FLAGGED with `PRESENCE_OUTSIDE_WINDOW` (P4-D11: never refused).
   * - **Unscheduled** (`occurrenceId: null`): needs a current PRESENCE policy allowing the kiosk
   *   action; FLAGGED with `UNSCHEDULED_PRESENCE`, no occurrence or assignment attribution.
   */
  private async confirmPresence(
    c: CaptureContext,
    state: KioskAttendanceState,
    allows: (a: KioskAction) => boolean,
  ): Promise<string> {
    const occurrenceId = c.body.occurrenceId ?? null;
    if (occurrenceId === null) {
      if (!allows('PRESENCE') || c.presenceRevisionIds.length === 0) throw notPermitted();
      const eventId = await this.insertEvent(c, 'PRESENCE_CONFIRM', {
        primary: true,
        policyRevisionIds: c.presenceRevisionIds,
      });
      const confirmationId = uuid7(c.now.getTime());
      await c.tx.$executeRaw`
        INSERT INTO presence_confirmations (id, person_id, event_id, confirmed_at, policy_revision_ids,
          status, flag_reason, created_at, updated_at)
        VALUES (${confirmationId}::uuid, ${c.personId}::uuid, ${eventId}::uuid, ${c.now}::timestamptz,
                ${[...c.presenceRevisionIds]}::uuid[], 'FLAGGED', 'UNSCHEDULED',
                ${c.now}::timestamptz, ${c.now}::timestamptz)`;
      await this.raise(c, 'UNSCHEDULED_PRESENCE', {
        localDate: c.today,
        eventId,
        confirmationId,
        dedupe: `UNSCHEDULED_PRESENCE:${confirmationId}`,
        details: {},
      });
      await this.flagNetwork(c, eventId);
      c.presence = { occurrenceId: null, status: 'FLAGGED', withinWindow: null };
      return eventId;
    }

    const r = await presenceResponsibility(c.tx, c.personId, occurrenceId, c.organization);
    if (!r) {
      throw new AppException('OCCURRENCE_NOT_ELIGIBLE', {
        detail: 'This responsibility is not available for you to confirm.',
        schedule: { attendanceState: state },
      });
    }
    const existing = (await liveConfirmations(c.tx, c.personId, [occurrenceId])).get(occurrenceId);
    if (existing) {
      throw new AppException('ALREADY_CONFIRMED', {
        detail: 'You have already confirmed this responsibility.',
        schedule: {
          attendanceState: state,
          presenceConfirmedAt: existing.confirmedAt.toISOString(),
        },
      });
    }
    const within = withinWindow(r, c.now);
    const eventId = await this.insertEvent(c, 'PRESENCE_CONFIRM', {
      primary: true,
      occurrenceId,
      occurrenceRevision: r.occurrenceRevision,
      policyRevisionIds: [r.policyRevisionId],
    });
    const confirmationId = uuid7(c.now.getTime());
    await c.tx.$executeRaw`
      INSERT INTO presence_confirmations (id, person_id, event_id, confirmed_at, occurrence_id,
        occurrence_revision, occurrence_local_date, assignment_id, segment_role,
        coverage_assignment_id, coverage_revision, segment_start_at, segment_end_at,
        segment_context, segment_fingerprint, fingerprint_version, window_opens_at,
        window_closes_at, within_window, owner_program_id, policy_revision_id, status, flag_reason,
        created_at, updated_at)
      VALUES (${confirmationId}::uuid, ${c.personId}::uuid, ${eventId}::uuid, ${c.now}::timestamptz,
              ${occurrenceId}::uuid, ${r.occurrenceRevision}::int, ${r.localDate}::date,
              ${r.assignmentId}::uuid, ${r.role}::presence_segment_role,
              ${r.coverageAssignmentId}::uuid, ${r.coverageRevision}::int,
              ${r.anchorStart}::timestamptz, ${r.anchorEnd}::timestamptz,
              ${JSON.stringify(r.context)}::jsonb, ${r.fingerprint}, ${PRESENCE_FINGERPRINT_VERSION}::smallint,
              ${r.windowOpensAt}::timestamptz, ${r.windowClosesAt}::timestamptz, ${within},
              ${r.ownerProgramId}::uuid, ${r.policyRevisionId}::uuid,
              ${within ? 'CONFIRMED' : 'FLAGGED'}::presence_confirmation_status,
              ${within ? null : 'OUTSIDE_WINDOW'}::presence_flag_reason,
              ${c.now}::timestamptz, ${c.now}::timestamptz)`;
    if (!within) {
      // A late confirmation keeps any PRESENCE_NOT_CONFIRMED prompt OPEN (4.4-Q5) and records it.
      const prompt = await c.tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM attendance_exceptions
        WHERE person_id = ${c.personId}::uuid AND occurrence_id = ${occurrenceId}::uuid
          AND type = 'PRESENCE_NOT_CONFIRMED' AND status = 'OPEN'
        ORDER BY created_at, id LIMIT 1`;
      await this.raise(c, 'PRESENCE_OUTSIDE_WINDOW', {
        localDate: r.localDate,
        eventId,
        confirmationId,
        occurrenceId,
        ownerProgramId: r.ownerProgramId,
        dedupe: `PRESENCE_OUTSIDE_WINDOW:${confirmationId}`,
        details: {
          timing: c.now.getTime() < r.windowOpensAt.getTime() ? 'EARLY' : 'LATE',
          ...(prompt[0] ? { notConfirmedExceptionId: prompt[0].id } : {}),
        },
      });
    }
    await this.flagNetwork(c, eventId);
    // The confirmation is an input of the occurrence's day as well as of the capture day.
    c.dates.add(r.localDate);
    c.presence = { occurrenceId, status: within ? 'CONFIRMED' : 'FLAGGED', withinWindow: within };
    return eventId;
  }

  private async insertEvent(
    c: CaptureContext,
    type: EventType,
    options: {
      readonly primary: boolean;
      readonly sessionRulesRevisionId?: string;
      /** Batch 4.4 (PRESENCE_CONFIRM): the confirmed occurrence and its published revision. */
      readonly occurrenceId?: string;
      readonly occurrenceRevision?: number;
      /** Batch 4.4: the policy revisions this evidence was captured under (default: kiosk). */
      readonly policyRevisionIds?: readonly string[];
    },
  ): Promise<string> {
    const id = uuid7(c.now.getTime());
    // Review M1: evidence is strictly ordered per Person. The first event of a request is written
    // only when its instant is after the Person's latest evidence (one statement, under the Person
    // lock); otherwise (the same millisecond, or a clock step) it is refused for retry rather than
    // written out of order, which the session and break guards would also refuse.
    const inserted = await c.tx.$executeRaw`
      INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
        client_reported_at, local_date, device_id, idempotency_scope, idempotency_key, request_hash,
        declared_assignment_id, session_rules_revision_id, policy_revision_ids, occurrence_id,
        occurrence_revision)
      SELECT ${id}::uuid, ${c.personId}::uuid, ${type}::attendance_event_type, 'KIOSK',
              ${c.now}::timestamptz, ${c.now}::timestamptz,
              ${c.body.clientTime ? new Date(c.body.clientTime) : null}::timestamptz,
              ${c.today}::date, ${c.ctx.deviceId}::uuid, ${`device:${c.ctx.deviceId}`},
              ${c.body.idempotencyKey}::uuid, ${c.requestHash},
              ${options.primary ? (c.body.declaredAssignmentId ?? null) : null}::uuid,
              ${options.sessionRulesRevisionId ?? null}::uuid,
              ${[...(options.policyRevisionIds ?? c.revisionIds)]}::uuid[],
              ${options.occurrenceId ?? null}::uuid, ${options.occurrenceRevision ?? null}::int
      WHERE ${c.ordered} OR NOT EXISTS (
        SELECT 1 FROM attendance_events e
        WHERE e.person_id = ${c.personId}::uuid AND e.occurred_at >= ${c.now}::timestamptz)`;
    if (inserted === 0) {
      throw new AppException('CONFLICT', {
        detail: 'Another action was just recorded for you. Please try again.',
      });
    }
    c.ordered = true;
    c.dates.add(c.today);
    return id;
  }

  /**
   * P4-D7 flag mode (review F7): a captured event from outside the location's allowlist keeps its
   * evidence and gets an approval-blocking exception about that event (never a refusal, never a
   * device incident on the employee's record).
   */
  private async flagNetwork(c: CaptureContext, eventId: string): Promise<void> {
    if (!c.ctx.networkUnexpected) return;
    await this.raise(c, 'NETWORK_UNEXPECTED', {
      localDate: c.today,
      eventId,
      dedupe: `NETWORK_UNEXPECTED:${eventId}`,
      details: {},
    });
  }

  /** Raise (or keep) a deduplicated exception (AI9): the same cause and inputs never repeat. */
  private async raise(
    c: CaptureContext,
    type: ExceptionType,
    input: {
      readonly localDate: string;
      readonly dedupe: string;
      readonly details: Record<string, number | string | boolean>;
      readonly eventId?: string;
      readonly sessionId?: string;
      readonly breakId?: string;
      readonly occurrenceId?: string;
      readonly confirmationId?: string;
      readonly ownerProgramId?: string | null;
    },
  ): Promise<void> {
    await raiseException(c.tx, { ...input, personId: c.personId, type, now: c.now });
    c.dates.add(input.localDate);
  }

  /**
   * 4.3-Q3: an administrator-facing diagnostic for a refused new session, written after the
   * capture rolled back (a DEVICE audit row with outcome FAILURE; ids and causes only).
   */
  private async diagnoseSessionRules(
    ctx: DeviceContext,
    diagnostic: Record<string, string>,
  ): Promise<void> {
    this.logger.warn({ event: 'attendance.session_rules_unavailable', ...diagnostic });
    try {
      await this.audit.record({
        action: 'attendance.capture.session_rules_unavailable',
        outcome: 'FAILURE',
        actor: { type: 'DEVICE', deviceId: ctx.deviceId },
        subject: { type: 'kiosk_device', id: ctx.deviceId },
        details: diagnostic,
      });
    } catch (error) {
      this.logger.error({ event: 'attendance.session_rules_diagnostic_failed', error });
    }
  }
}

interface SessionRules {
  readonly revisionId: string;
  readonly maxSessionMinutes: number;
  readonly longSessionMinutes: number | null;
}
