import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK,
  type AttendanceAllocationDecision,
  type AttendanceAllocationDecisionHistory,
  type AttendanceAllocationDecisionHistoryQuery,
  type AttendanceAllocationDecisionRequest,
  type AttendanceAllocationDecisionResult,
  attendanceAllocationDecisionResultSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { idempotencyKeyRequired } from '../attendance-correction/attendance-correction.service.js';
import { deriveWindow } from '../attendance-derivation/derive.js';
import {
  type DecisionFact,
  loadWindow,
  shiftDate,
} from '../attendance-derivation/derivation-inputs.js';
import { upsertRequests } from '../attendance/schedule-evidence.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { databaseCause } from '../scheduling/scheduling.service.js';
import {
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
} from '../workforce/scope-coverage.js';
import { organizationTimeZone } from './review-shared.js';
import {
  LINK_HISTORY_UNVERIFIED,
  selfBasis,
  selfLinks,
  unattributedPersons,
} from './self-links.js';

type Tx = Prisma.TransactionClient;

const FORBIDDEN_DETAIL = 'You do not have permission to perform this action.';
export const ALLOCATION_PERSON_NOT_FOUND = 'No person with this ID.';
const SELF_DETAIL =
  'You cannot allocate your own attendance. Another authorized person must do it.';
const UNAVAILABLE = 'Allocation decisions are temporarily unavailable. Try again shortly.';
/**
 * The one refusal for every item that cannot be decided as asked: no closed session holds it,
 * the time is (partly) scheduled, the target is foreign, a volunteer assignment, not in effect,
 * not TIMED or otherwise ineligible somewhere in the interval, or the interval overlaps another
 * current decision. One text, so a refusal never tells which (C3: nothing about an assignment
 * the caller may not see).
 */
const NOT_APPLICABLE =
  'An allocation could not be recorded as requested. Only unscheduled or ambiguous time of a closed session can be allocated, wholly, to an eligible assignment of the person; reload the day and try again.';

interface DecisionRow {
  id: string;
  person_id: string;
  session_id: string;
  owner_date: Date;
  start_at: Date;
  end_at: Date;
  assignment_id: string | null;
  reason: string;
  decided_by_id: string;
  decided_at: Date;
  supersedes_decision_id: string | null;
  superseded_by_id: string | null;
}

const DECISION_COLUMNS = Prisma.sql`d.id, d.person_id, d.session_id, d.owner_date, d.start_at,
  d.end_at, d.assignment_id, d.reason, d.decided_by_id, d.decided_at, d.supersedes_decision_id,
  (SELECT n.id FROM attendance_allocation_decisions n WHERE n.supersedes_decision_id = d.id)
    AS superseded_by_id`;

function toDecision(r: DecisionRow): AttendanceAllocationDecision {
  return {
    id: r.id,
    personId: r.person_id,
    sessionId: r.session_id,
    ownerDate: fromDbDate(r.owner_date),
    startAt: r.start_at.toISOString(),
    endAt: r.end_at.toISOString(),
    assignmentId: r.assignment_id,
    reason: r.reason,
    decidedById: r.decided_by_id,
    decidedAt: r.decided_at.toISOString(),
    supersedesDecisionId: r.supersedes_decision_id,
    supersededByDecisionId: r.superseded_by_id,
    current: r.superseded_by_id === null,
  };
}

/**
 * Phase 4.6C PR-1: allocation decisions (API-CONTRACTS §5b; OPEN-DECISIONS §0ac C1–C5;
 * BATCH-4.6C-NOTES.md).
 *
 * A record runs in one READ COMMITTED transaction under the shared access lock with the Person
 * row locked (the attendance serialization point), so it is strictly ordered with corrections,
 * approvals and the recompute consumer of the same Person. The decisions are validated by a dry
 * run of the derivation itself (every allocating item must come out wholly DECIDED to its
 * target), a recompute request is queued in the same transaction, and the database guard re-checks
 * the session, the C2 window, C1 links, the target's eligibility (C3), supersession, overlap and
 * the pending request. ORGANIZATION scope and MFA are enforced here only (B13-5).
 */
@Injectable()
export class AllocationDecisionsService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  async record(
    auth: AuthContext,
    body: AttendanceAllocationDecisionRequest,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceAllocationDecisionResult; replayed: boolean }> {
    if (key === null) throw idempotencyKeyRequired();
    try {
      return await this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const cov = await this.orgCoverage(tx, auth, grants, 'attendance.manage');
          const result = await this.idempotency.run(
            tx,
            {
              actorUserId: auth.user.id,
              key,
              scope: 'POST /attendance/allocation-decisions',
              body,
            },
            (stored) => attendanceAllocationDecisionResultSchema.parse(stored),
            async () => ({ status: 201, body: await this.apply(tx, auth, cov, body) }),
          );
          if (result.replayed) await this.authorizeReplay(tx, auth, cov, result.body);
          return result;
        },
        { lock: 'shared', transaction: { maxWait: 10_000, timeout: 30_000 } },
      );
    } catch (error) {
      throw mapDecisionDatabaseError(error);
    }
  }

  history(
    auth: AuthContext,
    personId: string,
    q: AttendanceAllocationDecisionHistoryQuery,
  ): Promise<AttendanceAllocationDecisionHistory> {
    const person = personId.toLowerCase();
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const cov = await this.orgCoverage(tx, auth, grants, 'attendance.read');
        // A read: no Person lock (review L3).
        const v = await this.visibility(tx, cov, person, false);
        if (!v.visible) throw new AccessRefusal('NOT_FOUND', ALLOCATION_PERSON_NOT_FOUND);
        const rows = await tx.$queryRaw<DecisionRow[]>`
          SELECT ${DECISION_COLUMNS} FROM attendance_allocation_decisions d
          WHERE d.person_id = ${person}::uuid
            AND d.owner_date BETWEEN ${q.from}::date AND ${q.to}::date
          ORDER BY d.owner_date, d.start_at, d.decided_at, d.id`;
        if (v.protected) await this.auditProtected(tx, auth, person, 'history', rows.length);
        return { personId: person, from: q.from, to: q.to, items: rows.map(toDecision) };
      },
      { lock: 'shared' },
    );
  }

  /**
   * ORGANIZATION scope only: the Person-day hash and its unscheduled and ambiguous time are
   * FULL-only (Q10, OD-4), so a program-scoped caller cannot see what a decision is about.
   */
  private async orgCoverage(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    permission: 'attendance.manage' | 'attendance.read',
  ): Promise<{ minors: Coverage; tz: string; today: string }> {
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      permission,
      'workforce.read_minors',
    ] as const);
    if (!cov[permission].org) {
      throw new AccessRefusal('FORBIDDEN', FORBIDDEN_DETAIL, {
        action: 'access.denied',
        details: { required: [permission], scope: 'ORGANIZATION', where: 'allocation_decision' },
      });
    }
    const tz = await organizationTimeZone(tx);
    return { minors: cov['workforce.read_minors'], tz, today: localDate(this.clock.now(), tz) };
  }

  /**
   * The Person exists, is not merged and its age protection is satisfied; locks the Person (the
   * attendance serialization point) unless `lock` is false.
   */
  private async visibility(
    tx: Tx,
    s: { minors: Coverage; today: string },
    personId: string,
    lock = true,
  ): Promise<{ visible: boolean; protected: boolean }> {
    const rows = await tx.$queryRaw<{ visible: boolean; protected: boolean }[]>`
      SELECT (p.status <> 'MERGED'
              AND ${minorOkSql(s.minors, Prisma.sql`p.id`, s.today)}) AS visible,
             ${protectedPersonSql(Prisma.sql`p.id`, s.today)} AS protected
      FROM persons p WHERE p.id = ${personId}::uuid
      ${lock ? Prisma.sql`FOR NO KEY UPDATE OF p` : Prisma.empty}`;
    return { visible: rows[0]?.visible === true, protected: rows[0]?.protected === true };
  }

  /** C1: never an account linked to the Person now, earlier or unattributably (no override). */
  private async selfCheck(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    phase: 'before' | 'after',
  ): Promise<void> {
    const basis = selfBasis(
      await selfLinks(tx, auth.user.id),
      personId,
      await unattributedPersons(tx, [personId]),
    );
    if (basis === null) return;
    // Only the current link precedes visibility; history or unverified never reveals a Person
    // the caller cannot see.
    if (phase === 'before' && basis !== 'current') return;
    throw new AccessRefusal(
      'SELF_ENTRY',
      basis === 'unverified' ? LINK_HISTORY_UNVERIFIED : SELF_DETAIL,
      {
        action: 'access.denied',
        details: { required: ['attendance.manage'], where: 'self_allocation', basis },
        subject: { type: 'person', id: personId },
      },
    );
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    s: { minors: Coverage; tz: string; today: string },
    body: AttendanceAllocationDecisionRequest,
  ): Promise<AttendanceAllocationDecisionResult> {
    const personId = body.personId.toLowerCase();
    await this.selfCheck(tx, auth, personId, 'before');
    const v = await this.visibility(tx, s, personId);
    if (!v.visible) throw new AccessRefusal('NOT_FOUND', ALLOCATION_PERSON_NOT_FOUND);
    await this.selfCheck(tx, auth, personId, 'after');

    // C2: the last 62 days including the boundary; never a future owner date.
    const ownerDate = body.ownerDate;
    if (
      ownerDate > s.today ||
      ownerDate < shiftDate(s.today, -ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK)
    ) {
      throw new AppException('CORRECTION_OUT_OF_RANGE', {
        detail: `Allocation decisions can be recorded for the last ${ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK} days only, never for a future date.`,
      });
    }

    // Bound to the Person-day derivation the reviewer saw.
    const day = await tx.$queryRaw<
      { state: string; hash: string | null; version: number | null }[]
    >`
      SELECT derivation_state::text AS state, encode(derivation_hash, 'hex') AS hash,
             derivation_version AS version
      FROM attendance_days WHERE person_id = ${personId}::uuid AND local_date = ${ownerDate}::date`;
    const d = day[0];
    if (
      !d ||
      (d.state !== 'FULL' && d.state !== 'PROVISIONAL') ||
      d.hash !== body.derivationHash ||
      d.version !== body.derivationVersion
    ) {
      throw new AppException('ATTENDANCE_CHANGED', {
        detail: 'The attendance for this day changed since you loaded it. Reload and try again.',
      });
    }
    const pending = await tx.$queryRaw<{ pending: boolean }[]>`
      SELECT attendance_approval_recompute_pending(${personId}::uuid, ${ownerDate}::date) AS pending`;
    if (pending[0]?.pending === true) {
      throw new AppException('ATTENDANCE_RECOMPUTE_PENDING', {
        detail:
          'This day is being recalculated after an earlier change. Reload it when that finishes and try again.',
      });
    }

    const notApplicable = () =>
      new AppException('ALLOCATION_NOT_APPLICABLE', { detail: NOT_APPLICABLE });
    const items = body.items.map((i) => ({
      ...i,
      id: randomUUID(),
      start: Date.parse(i.startAt),
      end: Date.parse(i.endAt),
      assignmentId: i.assignmentId?.toLowerCase() ?? null,
      supersedes: i.supersedesDecisionId?.toLowerCase() ?? null,
    }));

    // Supersession: the current decision of the same Person, owner date and exact interval.
    const superseded = items.flatMap((i) => (i.supersedes ? [i.supersedes] : []));
    const prior = new Map<string, DecisionRow>();
    if (superseded.length > 0) {
      const rows = await tx.$queryRaw<DecisionRow[]>`
        SELECT ${DECISION_COLUMNS} FROM attendance_allocation_decisions d
        WHERE d.id = ANY(${superseded}::uuid[]) AND d.person_id = ${personId}::uuid`;
      for (const r of rows) prior.set(r.id, r);
    }
    const sessionOf = new Map<string, string>();
    for (const i of items) {
      if (i.supersedes) {
        const p = prior.get(i.supersedes);
        if (
          !p ||
          fromDbDate(p.owner_date) !== ownerDate ||
          p.start_at.getTime() !== i.start ||
          p.end_at.getTime() !== i.end
        ) {
          throw notApplicable();
        }
        if (p.superseded_by_id !== null) {
          throw new AppException('CONFLICT', {
            detail: 'That decision was already replaced. Reload the decisions and try again.',
          });
        }
        if (i.assignmentId === null) {
          // A revocation keeps its predecessor's session (which may since be voided or replaced).
          sessionOf.set(i.id, p.session_id);
          continue;
        }
      }
      const s2 = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM timed_sessions t
        WHERE t.person_id = ${personId}::uuid AND t.status = 'CLOSED'
          AND t.local_date = ${ownerDate}::date
          AND t.start_at <= ${new Date(i.start)}::timestamptz
          AND t.end_at >= ${new Date(i.end)}::timestamptz
        ORDER BY t.id LIMIT 1`;
      if (!s2[0]) throw notApplicable();
      sessionOf.set(i.id, s2[0].id);
    }

    // Dry run: the derivation with these decisions must give every allocating item's whole
    // interval to its target (unscheduled or ambiguous time only, eligible throughout, C3–C5).
    const loaded = await loadWindow(tx, personId, ownerDate);
    const replaced = new Set(superseded);
    const decisions: DecisionFact[] = [
      ...loaded.decisions.filter((x) => !replaced.has(x.id)),
      ...items.flatMap((i) =>
        i.assignmentId === null
          ? []
          : [
              {
                id: i.id,
                assignmentId: i.assignmentId,
                sessionId: sessionOf.get(i.id)!,
                ownerDate,
                start: i.start,
                end: i.end,
              },
            ],
      ),
    ];
    const materialized = loaded.owners.filter(
      (x) =>
        x === ownerDate ||
        loaded.storedDayStates.has(x) ||
        loaded.sessions.some((y) => y.ownerDate === x),
    );
    const dry = deriveWindow(
      { ...loaded, owners: materialized, decisions },
      loaded.existingAssignmentDays,
    );
    const owner = dry.owners.find((o) => o.date === ownerDate);
    for (const i of items) {
      if (i.assignmentId === null) continue;
      const got = (owner?.allocations ?? [])
        .filter((a) => a.role === 'DECIDED' && a.decision?.id === i.id)
        .reduce((n, a) => n + (a.end - a.start), 0);
      if (got !== i.end - i.start) throw notApplicable();
    }

    // Every change is recomputed (and stored approvals invalidated by the consumer, AI16); the
    // database guard requires the pending request before a decision is written.
    const now = this.clock.now();
    await upsertRequests(
      tx,
      [{ personId, date: ownerDate }],
      'ALLOCATION_DECISION',
      items[0]!.id,
      now,
    );
    for (const i of items) {
      await tx.$executeRaw`
        INSERT INTO attendance_allocation_decisions (id, person_id, session_id, owner_date,
          start_at, end_at, assignment_id, reason, decided_by_id, decided_at,
          supersedes_decision_id, correlation_id)
        VALUES (${i.id}::uuid, ${personId}::uuid, ${sessionOf.get(i.id)!}::uuid,
          ${ownerDate}::date, ${new Date(i.start)}::timestamptz, ${new Date(i.end)}::timestamptz,
          ${i.assignmentId}::uuid, ${body.reason}, ${auth.user.id}::uuid, ${now}::timestamptz,
          ${i.supersedes}::uuid, ${items[0]!.id}::uuid)`;
      await this.audit.record(
        {
          action: 'attendance.allocation_decision.recorded',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'attendance_allocation_decision', id: i.id },
          reason: body.reason,
          details: {
            personId,
            ownerDate,
            startAt: new Date(i.start).toISOString(),
            endAt: new Date(i.end).toISOString(),
            assignmentId: i.assignmentId ?? 'REVOKED',
            ...(i.supersedes ? { supersedes: i.supersedes } : {}),
          },
        },
        tx,
      );
    }
    if (v.protected) await this.auditProtected(tx, auth, personId, 'record', items.length);

    const rows = await tx.$queryRaw<DecisionRow[]>`
      SELECT ${DECISION_COLUMNS} FROM attendance_allocation_decisions d
      WHERE d.id = ANY(${items.map((i) => i.id)}::uuid[])
      ORDER BY d.start_at, d.id`;
    return { personId, ownerDate, decisions: rows.map(toDecision), recomputePending: true };
  }

  /**
   * A replay discloses the stored decisions again, so it needs the caller's current authority:
   * ORGANIZATION scope (checked before), visibility and no link to the Person. Any change refuses
   * the whole replay (`403`, audited).
   */
  private async authorizeReplay(
    tx: Tx,
    auth: AuthContext,
    s: { minors: Coverage; today: string },
    body: AttendanceAllocationDecisionResult,
  ): Promise<void> {
    const v = await this.visibility(tx, s, body.personId);
    const basis = selfBasis(
      await selfLinks(tx, auth.user.id),
      body.personId,
      await unattributedPersons(tx, [body.personId]),
    );
    if (!v.visible || basis !== null) {
      throw new AccessRefusal('FORBIDDEN', FORBIDDEN_DETAIL, {
        action: 'access.denied',
        details: { required: ['attendance.manage'], where: 'allocation_decision_replay' },
      });
    }
    if (v.protected) {
      await this.auditProtected(tx, auth, body.personId, 'record', body.decisions.length, true);
    }
  }

  /** One minimal row per protected Person read (no dates, times or assignments); `503` on failure. */
  private async auditProtected(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    operation: 'record' | 'history',
    items: number,
    replayed = false,
  ): Promise<void> {
    try {
      await this.audit.record(
        {
          action: 'attendance.allocation_decision.protected_viewed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'person', id: personId },
          details: {
            view: 'attendance_allocation_decisions',
            operation,
            items,
            ...(replayed ? { replayed: true } : {}),
          },
        },
        tx,
      );
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
  }
}

/** Database refusals reachable only through races the locks do not order, or bypassed checks. */
export function mapDecisionDatabaseError(error: unknown): unknown {
  if (error instanceof AppException || error instanceof AccessRefusal) return error;
  const cause = databaseCause(error);
  const message = cause.message ?? '';
  const prismaCode = (error as { code?: unknown }).code;
  if (
    cause.code === '40P01' ||
    cause.code === '40001' ||
    cause.code === '55P03' ||
    prismaCode === 'P2028' ||
    prismaCode === 'P2034'
  ) {
    return new AppException('CONFLICT', {
      detail: 'Attendance was being updated for this person. Nothing was changed; try again.',
    });
  }
  if (message.includes('ALREADY_SUPERSEDED')) {
    return new AppException('CONFLICT', {
      detail: 'That decision was already replaced. Reload the decisions and try again.',
    });
  }
  if (message.includes('SELF_ALLOCATION')) {
    return new AppException('SELF_ENTRY', { detail: SELF_DETAIL });
  }
  if (message.includes('CORRECTION_OUT_OF_RANGE')) {
    return new AppException('CORRECTION_OUT_OF_RANGE', {
      detail: `Allocation decisions can be recorded for the last ${ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK} days only, never for a future date.`,
    });
  }
  if (['23P01', '23514', '23503', '23505'].includes(cause.code ?? '')) {
    return new AppException('ALLOCATION_NOT_APPLICABLE', { detail: NOT_APPLICABLE });
  }
  return error;
}
