import { Injectable } from '@nestjs/common';
import {
  type AttendanceEventChangeResponse,
  type AttendanceEventCorrectRequest,
  type AttendanceEventVoidRequest,
  attendanceEventChangeResponseSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { datesBetween } from '../attendance/policy-resolution.js';
import { requestRecompute } from '../attendance/recompute-requests.js';
import {
  authorizeDates,
  manualEligibility,
  NOT_FOUND,
  timeZone,
} from '../attendance-manual/manual-authority.js';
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
import {
  assertReaches,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
} from '../workforce/scope-coverage.js';
import {
  appendChainEvent,
  assertFits,
  breaksOf,
  type BreakRow,
  type Chain,
  chronology,
  dateOf,
  effectiveOf,
  enterReconstruction,
  insertReconstructed,
  liveSessionOfRoot,
  loadChain,
  MAX_CORRECTION_MS,
  PHYSICAL_TYPES,
  type PhysicalType,
  planReplacement,
  raiseMissingClockIn,
  raiseReplacementExceptions,
  rowDates,
  type SessionRow,
  sessionDates,
  supersedeMissingClockIn,
  supersedeSessionExceptions,
  voidSession,
} from './evidence.js';

type Tx = Prisma.TransactionClient;
type Grants = Parameters<typeof nonSelf>[0];

const EVENT_NOT_FOUND = 'Attendance event not found.';
const SELF_ENTRY_DETAIL =
  'You cannot correct your own attendance. Another authorized person must do it.';
const iso = (d: Date) => d.toISOString();

/** What the caller asked for, normalized. */
export type Change =
  | { readonly kind: 'CORRECT'; readonly at: Date; readonly reason: string }
  | { readonly kind: 'REVERT'; readonly reason: string }
  | { readonly kind: 'VOID'; readonly reason: string };

/** The target and where it lives, read under the Person lock. */
export interface Target {
  readonly chain: Chain;
  readonly session: SessionRow | null;
  readonly breaks: readonly BreakRow[];
}

/** §5.4, §14.3: every correct, void and accept carries an `Idempotency-Key` (review finding 4). */
export const idempotencyKeyRequired = () =>
  new AppException('VALIDATION_FAILED', {
    detail: 'An Idempotency-Key header (a UUID) is required for this change.',
  });

/**
 * Batch 4.6-min B: `POST /attendance/events/:id/correct` and `…/void`
 * (BATCH-4.6MIN-B-DESIGN §2–§5; Owner decisions B-1–B-21, D-1–D-19, R-1–R-3, D-14).
 *
 * In one READ COMMITTED transaction, in the approved order (§3, §6.1): the shared access lock
 * and session re-check (MFA for sensitive grants), user-scoped idempotency, the Person row
 * (`FOR NO KEY UPDATE`), authorization over every affected date of the old and the proposed
 * session (never the recording date, R10), self-entry with link history (fail closed), then
 * validation (§3.3, nothing written on a refusal), then the writes: the chain event (stamped by
 * the database clock), the session's VOID with its cause, the RECONSTRUCTED replacement and its
 * breaks, the exception supersession and re-raise, recompute requests (affected dates plus the
 * recording date, D-12) and the audit row. Any failure rolls back all of it; a failed audit
 * write is `503`.
 *
 * Voids (B-3, D-15 a): `EVENT` of a CLOCK_IN makes its session VOID with no replacement and
 * voids every break pair of it in the same transaction (the CLOCK_OUT becomes an orphan that
 * reports MISSING_CLOCK_IN); `EVENT` of a BREAK_START also voids its BREAK_END; `EVENT` of an
 * orphan CLOCK_OUT supersedes its MISSING_CLOCK_IN; any other `EVENT` void is refused.
 * `LAST_CORRECTION` reverts one correction.
 */
@Injectable()
export class AttendanceCorrectionService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  correct(
    auth: AuthContext,
    eventId: string,
    body: AttendanceEventCorrectRequest,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceEventChangeResponse; replayed: boolean }> {
    return this.run(auth, eventId, key, 'POST /attendance/events/:id/correct', body, {
      kind: 'CORRECT',
      at: new Date(body.correctedOccurredAt),
      reason: body.reason,
    });
  }

  void(
    auth: AuthContext,
    eventId: string,
    body: AttendanceEventVoidRequest,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceEventChangeResponse; replayed: boolean }> {
    return this.run(
      auth,
      eventId,
      key,
      'POST /attendance/events/:id/void',
      body,
      body.voidScope === 'EVENT'
        ? { kind: 'VOID', reason: body.reason }
        : { kind: 'REVERT', reason: body.reason },
    );
  }

  private run(
    auth: AuthContext,
    eventId: string,
    key: string | null,
    scope: string,
    body: AttendanceEventCorrectRequest | AttendanceEventVoidRequest,
    change: Change,
  ): Promise<{ status: number; body: AttendanceEventChangeResponse; replayed: boolean }> {
    if (key === null) return Promise.reject(idempotencyKeyRequired());
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const result = await this.idempotency.run(
          tx,
          // The request hash covers the path id and the body (§5.4).
          { actorUserId: auth.user.id, key, scope, body: { eventId, ...body } },
          (stored) => attendanceEventChangeResponseSchema.parse(stored),
          async () => ({
            status: 201,
            body: await this.apply(tx, auth, grants, eventId, change),
          }),
        );
        if (result.replayed)
          await this.authorizeReplay(tx, auth, grants, eventId, change, result.body);
        return result;
      },
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 15_000 } },
    );
  }

  /**
   * A replay releases the stored response again, so it needs the caller's current authority
   * (IdempotencyService contract; pre-merge review L1): the same Person checks in the same order
   * as a first attempt, every date the stored response names, the self-action rule, and the
   * Person-keyed protected-view row. Any refusal rolls back; a replay writes nothing else.
   */
  private async authorizeReplay(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    eventId: string,
    change: Change,
    stored: AttendanceEventChangeResponse,
  ): Promise<void> {
    const p = await this.authorizePerson(tx, auth, grants, eventId);
    await authorizeDates(tx, p.manage, p.personId, p.tz, [...stored.affectedDates].sort());
    await this.refuseSelf(tx, auth, p.personId);
    await this.protectedView(tx, auth, p.personId, p.tz, p.now, change.kind === 'CORRECT', true);
  }

  /**
   * The Person-level checks, in the approved order (§5.1): the current link first, then the
   * Person, reach of `attendance.manage`, and `workforce.read_minors` for a protected Person.
   */
  private async authorizePerson(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    eventId: string,
  ): Promise<{ personId: string; manage: Coverage; tz: string; now: Date }> {
    const owner = await tx.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM attendance_events WHERE id = ${eventId}::uuid`;
    const personId = owner[0]?.person_id;
    if (!personId) throw new AccessRefusal('NOT_FOUND', EVENT_NOT_FOUND);
    // The Person linked now is refused first (as manual entry); nothing else is revealed.
    if (typeof auth.user.personId === 'string' && auth.user.personId === personId) {
      throw new AppException('SELF_ENTRY', { detail: SELF_ENTRY_DETAIL });
    }
    const exists = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED'
      FOR NO KEY UPDATE`;
    if (exists.length === 0) throw new AccessRefusal('NOT_FOUND', EVENT_NOT_FOUND);

    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.manage',
      'workforce.read_minors',
    ] as const);
    const manage = cov['attendance.manage'];
    assertReaches(manage, 'attendance.manage', 'attendance_event');
    const now = this.clock.now();
    const tz = await timeZone(tx);
    const minors = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`${personId}::uuid`, localDate(now, tz))} AS ok`;
    if (minors[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    return { personId, manage, tz, now };
  }

  /** D3 with history (§5.1): never an account that is or was linked to the Person. */
  private async refuseSelf(tx: Tx, auth: AuthContext, personId: string): Promise<void> {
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

  /**
   * A response about an age-protected Person is also recorded by Person (as OPEN-DECISIONS §0r
   * item 2), because the change's own audit row is keyed to the event. A failure is a `503`.
   */
  private async protectedView(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    tz: string,
    now: Date,
    corrected: boolean,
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
            operation: corrected ? 'correct' : 'void',
            items: 1,
            ...(replayed ? { replayed: true } : {}),
          },
        },
        tx,
      );
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail: 'The change could not be recorded. Nothing was changed; try again.',
      });
    }
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    eventId: string,
    change: Change,
  ): Promise<AttendanceEventChangeResponse> {
    const { personId, manage, tz, now } = await this.authorizePerson(tx, auth, grants, eventId);

    const target = await this.loadTarget(tx, eventId);
    if (!target) throw new AccessRefusal('NOT_FOUND', EVENT_NOT_FOUND);
    const { chain } = target;

    // §3.3 order (review R9): authority over every affected date of the old and the proposed
    // session first, so no refusal reveals evidence on a date the caller does not cover.
    await authorizeDates(
      tx,
      manage,
      personId,
      tz,
      await this.affectedDates(tx, target, change, tz),
    );
    await this.refuseSelf(tx, auth, personId);

    this.validateTarget(target, eventId, change, now);
    const ctx: Ctx = { tx, auth, personId, tz, now, manage, change, target };
    if (change.kind === 'VOID') return this.voidEvent(ctx);
    const at = change.kind === 'CORRECT' ? change.at : chain.stack[chain.stack.length - 2]!;
    return this.moveEvent(ctx, at);
  }

  /** Read under the Person lock: the chain, its live session and that session's breaks. */
  async loadTarget(tx: Tx, eventId: string): Promise<Target | null> {
    const chain = await loadChain(tx, eventId);
    if (!chain) return null;
    const physical = (PHYSICAL_TYPES as readonly string[]).includes(chain.rootType);
    const session = physical ? await liveSessionOfRoot(tx, chain.rootId) : null;
    const breaks = session ? await breaksOf(tx, session.id) : [];
    return { chain, session, breaks };
  }

  /**
   * The dates to authorize (§2.5): the old session from its start to its end (or horizon), and the
   * proposed one, computed from the proposed instants without validating them; for evidence with
   * no live session, its own date and the proposed one.
   */
  async affectedDates(tx: Tx, t: Target, change: Change, tz: string): Promise<string[]> {
    const proposed =
      change.kind === 'CORRECT'
        ? change.at
        : change.kind === 'REVERT' && t.chain.stack.length >= 2
          ? t.chain.stack[t.chain.stack.length - 2]!
          : null;
    const dates = new Set<string>([localDate(t.chain.effectiveAt, tz)]);
    if (proposed) dates.add(localDate(proposed, tz));
    const s = t.session;
    if (!s) return [...dates];
    for (const d of rowDates(s, tz)) dates.add(d);
    if (proposed) {
      const eff = await effectiveOf(tx, sessionRoots(s, t.breaks));
      const startAt =
        s.start_event_id === t.chain.rootId ? proposed : eff.get(s.start_event_id)!.at;
      let cover: Date;
      if (s.status === 'CLOSED' && s.end_event_id) {
        cover = s.end_event_id === t.chain.rootId ? proposed : eff.get(s.end_event_id)!.at;
      } else {
        // The capture rule from the proposed start: least(marker, start + maximum).
        const marker = await tx.$queryRaw<{ at: Date }[]>`
          SELECT occurred_at AS at FROM attendance_events WHERE id = ${s.unresolved_event_id}::uuid`;
        const markerAt = marker[0]?.at ?? s.horizon_at;
        cover = new Date(
          Math.min(markerAt.getTime(), startAt.getTime() + s.max_session_minutes * 60_000),
        );
      }
      const from = [dateOf(s.local_date), localDate(startAt, tz)].sort()[0]!;
      const to = [localDate(cover, tz), localDate(startAt, tz)].sort()[1]!;
      if (from <= to) for (const d of datesBetween(from, to)) dates.add(d);
    }
    return [...dates].sort();
  }

  /** §2.2 / §2.4 refusals that depend only on the chain and its session. */
  validateTarget(t: Target, eventId: string, change: Change, now: Date): void {
    const { chain, session } = t;
    if (!(PHYSICAL_TYPES as readonly string[]).includes(chain.rootType)) {
      throw new AppException('CORRECTION_NOT_APPLICABLE', {
        detail: 'Only clock and break evidence can be corrected or voided.',
      });
    }
    if (chain.voided) {
      throw new AppException('EVENT_VOIDED', { detail: 'This evidence was voided.' });
    }
    if (chain.headId !== eventId) {
      throw new AppException('ALREADY_SUPERSEDED', {
        detail: 'This evidence was already corrected. Correct or void the latest correction.',
      });
    }
    if (session?.status === 'OPEN') {
      throw new AppException('ATTENDANCE_SESSION_OPEN', {
        detail: 'This evidence belongs to an open session. Close the session first.',
      });
    }
    const type = chain.rootType as PhysicalType;
    const orphanClockOut = type === 'CLOCK_OUT' && session === null;
    if (change.kind === 'VOID') {
      if (orphanClockOut) return;
      if (type === 'CLOCK_OUT' || type === 'BREAK_END') {
        throw new AppException('VOID_NOT_SUPPORTED', {
          detail: 'This evidence cannot be voided. Correct its time instead.',
        });
      }
    }
    if (session === null && !orphanClockOut) {
      throw new AppException('EVENT_NOT_IN_SESSION', {
        detail: 'This evidence no longer belongs to a session.',
      });
    }
    if (change.kind === 'REVERT' && chain.stack.length < 2) {
      throw new AppException('NO_CORRECTION_TO_REVERT', {
        detail: 'This evidence has no correction to revert.',
      });
    }
    if (change.kind === 'CORRECT') {
      if (change.at.getTime() >= now.getTime()) {
        throw new AppException('ATTENDANCE_TIME_INVALID', {
          detail: 'A corrected time must be in the past.',
        });
      }
      if (Math.abs(change.at.getTime() - chain.originalAt.getTime()) > MAX_CORRECTION_MS) {
        throw new AppException('CORRECTION_OUT_OF_RANGE', {
          detail: 'A corrected time must be within 24 hours of the original time.',
        });
      }
      if (change.at.getTime() === chain.effectiveAt.getTime()) {
        throw new AppException('VALIDATION_FAILED', {
          errors: [
            {
              location: 'body',
              path: 'correctedOccurredAt',
              code: 'unchanged',
              message: 'must differ from the current time of this evidence',
            },
          ],
        });
      }
    }
  }

  /** CORRECT or LAST_CORRECTION: the root moves to `at` (§3). */
  async moveEvent(c: Ctx, at: Date): Promise<AttendanceEventChangeResponse> {
    const { tx, target, personId, tz, now } = c;
    const { chain, session } = target;
    if (c.change.kind === 'CORRECT') {
      // §3.3 / A15: the moved instant lies where a TIMED policy allowing MANUAL applies.
      await manualEligibility(tx, personId, localDate(at, tz), at);
    }
    if (session === null) return this.moveOrphan(c, at);

    const before = await effectiveOf(tx, sessionRoots(session, target.breaks));
    const after = new Map(before);
    after.set(chain.rootId, { voided: false, at, headId: chain.headId });
    const plan = await planReplacement(tx, session, target.breaks, after, tz);
    await assertFits(tx, personId, plan, [session.id], []);

    await enterReconstruction(tx);
    const event = await this.append(c, chain.headId);
    await voidSession(tx, session.id, 'EVIDENCE_CORRECTED', event.id, now);
    const ids = await insertReconstructed(tx, personId, plan, session.id, now);
    const superseded = await supersedeSessionExceptions(tx, session.id, 'EVIDENCE_CORRECTED', now);
    const raised = await raiseReplacementExceptions(
      tx,
      personId,
      plan,
      ids,
      'EVIDENCE_CORRECTED',
      now,
    );
    const dates = new Set([
      ...rowDates(session, tz),
      ...sessionDates(plan, tz),
      event.recordedDate,
    ]);
    return this.finish(c, event, {
      effectiveAt: at,
      previousAt: chain.effectiveAt,
      voidedSessionId: session.id,
      replacementSessionId: ids.sessionId,
      orphaned: [],
      pairVoids: [],
      breakPairsVoided: 0,
      superseded,
      raised,
      dates,
    });
  }

  /**
   * An orphan CLOCK_OUT moves (§2.4): no session changes. Its MISSING_CLOCK_IN stays when the date
   * is unchanged; otherwise it is superseded and raised again on the new date under the new
   * identity `MISSING_CLOCK_IN:<root>:<head>` (D-18 ii). An orphan never moves inside a session.
   */
  private async moveOrphan(c: Ctx, at: Date): Promise<AttendanceEventChangeResponse> {
    const { tx, target, personId, tz, now } = c;
    const { chain } = target;
    const inside = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM timed_sessions
      WHERE person_id = ${personId}::uuid AND status <> 'VOID'
        AND start_at <= ${at}::timestamptz AND coalesce(end_at, horizon_at) >= ${at}::timestamptz
      LIMIT 1`;
    if (inside.length > 0) {
      throw chronology('The clock-out would fall inside other attendance of this Person.');
    }
    await enterReconstruction(tx);
    const event = await this.append(c, chain.headId);
    const newDate = localDate(at, tz);
    const open = await tx.$queryRaw<{ id: string; local_date: Date }[]>`
      SELECT id, local_date FROM attendance_exceptions
      WHERE event_id = ${chain.rootId}::uuid AND type = 'MISSING_CLOCK_IN' AND status = 'OPEN'
      FOR UPDATE`;
    let superseded: string[] = [];
    const raised: string[] = [];
    if (!open.some((x) => dateOf(x.local_date) === newDate)) {
      superseded = await supersedeMissingClockIn(tx, chain.rootId, 'EVIDENCE_CORRECTED', now);
      raised.push(
        await raiseMissingClockIn(
          tx,
          personId,
          chain.rootId,
          event.id,
          at,
          tz,
          'EVIDENCE_CORRECTED',
          now,
        ),
      );
    }
    const dates = new Set([localDate(chain.effectiveAt, tz), newDate, event.recordedDate]);
    return this.finish(c, event, {
      effectiveAt: at,
      previousAt: chain.effectiveAt,
      voidedSessionId: null,
      replacementSessionId: null,
      orphaned: [],
      pairVoids: [],
      breakPairsVoided: 0,
      superseded,
      raised,
      dates,
    });
  }

  /** VOID `EVENT` (§2.4, D-15 a). */
  private async voidEvent(c: Ctx): Promise<AttendanceEventChangeResponse> {
    const { tx, target, personId, tz, now } = c;
    const { chain, session, breaks } = target;
    if (session === null) {
      // An orphan CLOCK_OUT: its MISSING_CLOCK_IN is superseded.
      await enterReconstruction(tx);
      const event = await this.append(c, chain.headId, 'EVENT');
      const superseded = await supersedeMissingClockIn(tx, chain.rootId, 'EVIDENCE_VOIDED', now);
      return this.finish(c, event, {
        effectiveAt: null,
        previousAt: chain.effectiveAt,
        voidedSessionId: null,
        replacementSessionId: null,
        orphaned: [],
        pairVoids: [],
        breakPairsVoided: 0,
        superseded,
        raised: [],
        dates: new Set([localDate(chain.effectiveAt, tz), event.recordedDate]),
      });
    }
    const heads = await effectiveOf(tx, sessionRoots(session, breaks));
    const headOf = (root: string) => heads.get(root)!.headId;

    if (chain.rootType === 'CLOCK_IN') {
      // The session becomes VOID with no replacement; every break pair is voided with it (D-15 a);
      // its live CLOCK_OUT becomes an orphan that reports MISSING_CLOCK_IN.
      await enterReconstruction(tx);
      const event = await this.append(c, chain.headId, 'EVENT');
      const pairVoids: string[] = [];
      for (const b of breaks) {
        pairVoids.push((await this.append(c, headOf(b.start_event_id), 'EVENT')).id);
        if (b.end_event_id && !b.auto_closed) {
          pairVoids.push((await this.append(c, headOf(b.end_event_id), 'EVENT')).id);
        }
      }
      await voidSession(tx, session.id, 'EVIDENCE_VOIDED', event.id, now);
      const superseded = await supersedeSessionExceptions(tx, session.id, 'EVIDENCE_VOIDED', now);
      const orphaned: string[] = [];
      const raised: string[] = [];
      if (session.end_event_id) {
        orphaned.push(session.end_event_id);
        // Keyed by the root and the change that orphaned it, so an earlier decision about the
        // same clock-out never suppresses the new flag (B-21).
        raised.push(
          await raiseMissingClockIn(
            tx,
            personId,
            session.end_event_id,
            event.id,
            heads.get(session.end_event_id)!.at,
            tz,
            'EVIDENCE_VOIDED',
            now,
          ),
        );
      }
      return this.finish(c, event, {
        effectiveAt: null,
        previousAt: chain.effectiveAt,
        voidedSessionId: session.id,
        replacementSessionId: null,
        orphaned,
        pairVoids,
        breakPairsVoided: breaks.length,
        superseded,
        raised,
        dates: new Set([...rowDates(session, tz), event.recordedDate]),
      });
    }

    // BREAK_START: the pair is voided and the session replaced without it (review N6).
    const brk = breaks.find((b) => b.start_event_id === chain.rootId);
    if (!brk) throw new Error('break not found');
    const after = new Map(heads);
    after.set(chain.rootId, { ...heads.get(chain.rootId)!, voided: true });
    const pairEnd = brk.end_event_id && !brk.auto_closed ? brk.end_event_id : null;
    if (pairEnd) after.set(pairEnd, { ...heads.get(pairEnd)!, voided: true });
    const plan = await planReplacement(tx, session, breaks, after, tz);
    await assertFits(
      tx,
      personId,
      plan,
      [session.id],
      pairEnd ? [chain.rootId, pairEnd] : [chain.rootId],
    );

    await enterReconstruction(tx);
    const event = await this.append(c, chain.headId, 'EVENT');
    const pairVoids = pairEnd ? [(await this.append(c, headOf(pairEnd), 'EVENT')).id] : [];
    await voidSession(tx, session.id, 'EVIDENCE_CORRECTED', event.id, now);
    const ids = await insertReconstructed(tx, personId, plan, session.id, now);
    const superseded = await supersedeSessionExceptions(tx, session.id, 'EVIDENCE_CORRECTED', now);
    const raised = await raiseReplacementExceptions(
      tx,
      personId,
      plan,
      ids,
      'EVIDENCE_CORRECTED',
      now,
    );
    return this.finish(c, event, {
      effectiveAt: null,
      previousAt: chain.effectiveAt,
      voidedSessionId: session.id,
      replacementSessionId: ids.sessionId,
      orphaned: [],
      pairVoids,
      breakPairsVoided: 1,
      superseded,
      raised,
      dates: new Set([...rowDates(session, tz), ...sessionDates(plan, tz), event.recordedDate]),
    });
  }

  private append(c: Ctx, supersedesId: string, scope?: 'EVENT') {
    const { change } = c;
    return appendChainEvent(c.tx, {
      personId: c.personId,
      supersedesId,
      type: change.kind === 'CORRECT' ? 'CORRECTION' : 'VOID',
      ...(change.kind === 'CORRECT' ? { correctedAt: change.at } : {}),
      ...(change.kind === 'CORRECT'
        ? {}
        : { voidScope: scope ?? (change.kind === 'REVERT' ? 'LAST_CORRECTION' : 'EVENT') }),
      actorUserId: c.auth.user.id,
      reason: change.reason,
      now: c.now,
    });
  }

  /** Recompute requests (D-12), the audit row (in the transaction; `503` on failure), the response. */
  private async finish(
    c: Ctx,
    event: { id: string; recordedAt: Date; recordedDate: string },
    r: {
      readonly effectiveAt: Date | null;
      readonly previousAt: Date;
      readonly voidedSessionId: string | null;
      readonly replacementSessionId: string | null;
      readonly orphaned: readonly string[];
      readonly pairVoids: readonly string[];
      readonly breakPairsVoided: number;
      readonly superseded: readonly string[];
      readonly raised: readonly string[];
      readonly dates: ReadonlySet<string>;
    },
  ): Promise<AttendanceEventChangeResponse> {
    const { chain } = c.target;
    const dates = [...r.dates].sort();
    await requestRecompute(c.tx, { personId: c.personId, dates, eventId: event.id, now: c.now });
    const corrected = c.change.kind === 'CORRECT';
    const voidScope =
      c.change.kind === 'CORRECT' ? null : c.change.kind === 'VOID' ? 'EVENT' : 'LAST_CORRECTION';
    try {
      await this.audit.record(
        {
          action: corrected ? 'attendance.event.corrected' : 'attendance.event.voided',
          actor: { type: 'USER', userId: c.auth.user.id },
          subject: { type: 'attendance_event', id: event.id },
          reason: c.change.reason,
          details: {
            rootEventId: chain.rootId,
            rootType: chain.rootType,
            supersededEventId: chain.headId,
            ...(voidScope ? { voidScope } : {}),
            previousOccurredAt: iso(r.previousAt),
            effectiveOccurredAt: r.effectiveAt ? iso(r.effectiveAt) : null,
            // Audit redaction treats any key containing "session" as a secret: neutral names.
            voidedSpanId: r.voidedSessionId,
            replacementSpanId: r.replacementSessionId,
            orphanedEventIds: [...r.orphaned],
            pairVoidEventIds: [...r.pairVoids],
            breakPairsVoided: r.breakPairsVoided,
            supersededExceptionIds: [...r.superseded],
            raisedExceptionIds: [...r.raised],
            affectedDates: dates,
          },
        },
        c.tx,
      );
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail: 'The change could not be recorded. Nothing was changed; try again.',
      });
    }
    // The response releases the Person's attendance evidence (effective instants, sessions, dates).
    await this.protectedView(c.tx, c.auth, c.personId, c.tz, c.now, corrected, false);
    return {
      result: corrected ? 'CORRECTED' : 'VOIDED',
      eventId: event.id,
      rootEventId: chain.rootId,
      supersededEventId: chain.headId,
      rootType: chain.rootType as PhysicalType,
      voidScope,
      recordedAt: iso(event.recordedAt),
      effectiveOccurredAt: r.effectiveAt ? iso(r.effectiveAt) : null,
      voidedSessionId: r.voidedSessionId,
      replacementSessionId: r.replacementSessionId,
      orphanedEventIds: [...r.orphaned],
      breakPairsVoided: r.breakPairsVoided,
      affectedDates: dates,
    };
  }
}

export interface Ctx {
  readonly tx: Tx;
  readonly auth: AuthContext;
  readonly personId: string;
  readonly tz: string;
  readonly now: Date;
  readonly manage: Coverage;
  readonly change: Change;
  readonly target: Target;
}

/** Every root a session references. */
export function sessionRoots(s: SessionRow, breaks: readonly BreakRow[]): string[] {
  const ids = [s.start_event_id];
  if (s.end_event_id) ids.push(s.end_event_id);
  for (const b of breaks) {
    ids.push(b.start_event_id);
    if (b.end_event_id) ids.push(b.end_event_id);
  }
  return ids;
}
