import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type AttendanceApproval,
  type AttendanceApprovalList,
  type AttendanceApprovalListQuery,
  type AttendanceApprovalOutcome,
  type AttendanceApprovalReject,
  type AttendanceApprovalReopen,
  type AttendanceApprovalRequest,
  type AttendanceApprovalResult,
  type AttendanceApprovalResultItem,
  attendanceApprovalResultSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { idempotencyKeyRequired } from '../attendance-correction/attendance-correction.service.js';
import { reliableProgramSql } from '../attendance-read/attendance-read-access.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  assertReaches,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
} from '../workforce/scope-coverage.js';
import { assignmentDayCoveredSql, exceptionVisibleSql } from './review-scope.js';
import { organizationTimeZone } from './review-shared.js';
import {
  LINK_HISTORY_UNVERIFIED,
  selfBasis,
  type SelfLinks,
  selfLinks,
  unattributedPersons,
} from './self-links.js';

type Tx = Prisma.TransactionClient;
type Decision = 'APPROVED' | 'REJECTED';
type Item = AttendanceApprovalRequest['items'][number];

export const APPROVAL_NOT_FOUND = 'No attendance approval with this ID.';
const SELF_APPROVAL_DETAIL =
  'You cannot approve, reject or reopen your own attendance. Another authorized person must do it.';
const UNAVAILABLE = 'Attendance approvals are temporarily unavailable. Try again shortly.';
const FORBIDDEN_DETAIL = 'You do not have permission to perform this action.';

/** The caller's authority, re-read inside the transaction (never wider than now). */
interface Scope {
  readonly approve: Coverage;
  readonly read: Coverage;
  readonly minors: Coverage;
  readonly tz: string;
  readonly today: string;
  /** The Persons the caller's account is or was linked to (history; fails closed). */
  readonly self: SelfLinks;
}

interface Facts {
  readonly visible: boolean;
  readonly protected: boolean;
  readonly volunteer: boolean;
  readonly state: string | null;
  readonly hash: string | null;
  readonly version: number | null;
}

interface ApprovalRow {
  id: string;
  person_id: string;
  local_date: Date;
  assignment_id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  derivation_hash: string | null;
  decided_by_id: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  separation_override_reason: string | null;
  last_action: AttendanceApproval['lastAction'];
  last_cause: string | null;
  last_changed_at: Date;
  version: number;
}

const APPROVAL_COLUMNS = Prisma.sql`ap.id, ap.person_id, ap.local_date, ap.assignment_id,
  ap.status::text AS status, encode(ap.derivation_hash, 'hex') AS derivation_hash,
  ap.decided_by_id, ap.decided_at, ap.decision_reason, ap.separation_override_reason,
  ap.last_action::text AS last_action, ap.last_cause, ap.last_changed_at, ap.version`;

/**
 * Owner decision 5 (PR #60): whether an assignment-day's APPROVED decision is settled, i.e. may be
 * consumed downstream (Phase 4.9 final approval, Phase 6 payroll). The stored status alone is not
 * enough: a Person-day awaiting recomputation keeps its APPROVED row until the consumer runs and
 * invalidates it, so a settled day also needs the current FULL derivation bound to the decision
 * (hash and version), no pending recompute request and no open approval-blocking exception. `ap`
 * is an `attendance_approvals` row and `da` the matching `attendance_day_assignments` row; the
 * aliases are literal types because they are spliced in raw.
 */
export function approvalSettledSql(ap: 'ap', da: 'da'): Prisma.Sql {
  const a = Prisma.raw(ap);
  const d = Prisma.raw(da);
  // CASE: the recompute and blocker lookups run only for rows that are otherwise settled.
  return Prisma.sql`(CASE WHEN ${a}.status = 'APPROVED' AND ${d}.derivation_state = 'FULL'
      AND ${a}.derivation_hash = ${d}.derivation_hash
      AND ${a}.derivation_version = ${d}.derivation_version
    THEN NOT attendance_approval_recompute_pending(${d}.person_id, ${d}.local_date)
      AND cardinality(attendance_approval_blocker_ids(${d}.person_id, ${d}.local_date,
                                                      ${d}.assignment_id)) = 0
    ELSE false END)`;
}

/**
 * Batch 4.6B PR-1: attendance-day approvals (API-CONTRACTS §9; ARCHITECTURE §10; OPEN-DECISIONS
 * P4-D17, P4-D18, P4-D28, P4-D32; Owner decisions D-3, D-4; BATCH-4.6B-NOTES.md).
 *
 * Every write runs in one READ COMMITTED transaction under the shared access lock, with the
 * affected Persons locked in ascending order (the attendance serialization point), so a decision
 * and a correction or recomputation of the same Person-day are strictly ordered (AT39). The
 * database guard re-checks the eligibility rules (self links, volunteer, FULL hash and version,
 * blockers, pending recompute, authored evidence without an override reason); scope coverage and
 * the ORGANIZATION override authority are enforced here only (B13-5). Invalidation is done by the
 * database (AI16).
 */
@Injectable()
export class AttendanceApprovalsService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  approve(
    auth: AuthContext,
    body: AttendanceApprovalRequest,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceApprovalResult; replayed: boolean }> {
    return this.decideAll(auth, 'APPROVED', 'POST /attendance/approvals', body, body.items, key);
  }

  reject(
    auth: AuthContext,
    body: AttendanceApprovalReject,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceApprovalResult; replayed: boolean }> {
    return this.decideAll(
      auth,
      'REJECTED',
      'POST /attendance/approvals/reject',
      body,
      body.items,
      key,
    );
  }

  private decideAll(
    auth: AuthContext,
    decision: Decision,
    scope: string,
    body: AttendanceApprovalRequest | AttendanceApprovalReject,
    items: readonly Item[],
    key: string | null,
  ): Promise<{ status: number; body: AttendanceApprovalResult; replayed: boolean }> {
    if (key === null) return Promise.reject(idempotencyKeyRequired());
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const s = await this.scope(tx, auth, grants);
        const result = await this.idempotency.run(
          tx,
          { actorUserId: auth.user.id, key, scope, body },
          (stored) => attendanceApprovalResultSchema.parse(stored),
          async () => ({
            status: 200,
            body: await this.apply(tx, auth, s, decision, items, body.reason ?? null),
          }),
        );
        if (result.replayed) await this.authorizeReplay(tx, auth, s, decision, result.body);
        return result;
      },
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 30_000 } },
    );
  }

  /** `attendance.approve` must reach something; the coverage of every related permission. */
  private async scope(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
  ): Promise<Scope> {
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.approve',
      'attendance.read',
      'workforce.read_minors',
    ] as const);
    assertReaches(cov['attendance.approve'], 'attendance.approve', 'attendance_approval');
    const tz = await organizationTimeZone(tx);
    return {
      approve: cov['attendance.approve'],
      read: cov['attendance.read'],
      minors: cov['workforce.read_minors'],
      tz,
      today: localDate(this.clock.now(), tz),
      self: await selfLinks(tx, auth.user.id),
    };
  }

  private async apply(
    tx: Tx,
    auth: AuthContext,
    s: Scope,
    decision: Decision,
    items: readonly Item[],
    reason: string | null,
  ): Promise<AttendanceApprovalResult> {
    const persons = [...new Set(items.map((i) => i.personId.toLowerCase()))].sort();
    // The approved lock order: every Person first, ascending, then the item rows.
    await tx.$queryRaw`
      SELECT id FROM persons WHERE id = ANY(${persons}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
    const unattributed = await unattributedPersons(tx, persons);
    const protectedItems = new Map<string, number>();
    const results: AttendanceApprovalResultItem[] = [];
    for (const raw of items) {
      const item = {
        ...raw,
        personId: raw.personId.toLowerCase(),
        assignmentId: raw.assignmentId.toLowerCase(),
      };
      const r = await this.decideOne(tx, auth, s, decision, item, reason, unattributed);
      if (r.protected && r.result.outcome !== 'NOT_FOUND') {
        protectedItems.set(item.personId, (protectedItems.get(item.personId) ?? 0) + 1);
      }
      results.push(r.result);
    }
    await this.auditProtected(
      tx,
      auth,
      decision === 'APPROVED' ? 'approve' : 'reject',
      protectedItems,
    );
    return { results };
  }

  private async decideOne(
    tx: Tx,
    auth: AuthContext,
    s: Scope,
    decision: Decision,
    item: Item,
    reason: string | null,
    unattributed: ReadonlySet<string>,
  ): Promise<{ result: AttendanceApprovalResultItem; protected: boolean }> {
    const base = { personId: item.personId, date: item.date, assignmentId: item.assignmentId };
    const out = (
      outcome: AttendanceApprovalOutcome,
      extra: Partial<AttendanceApprovalResultItem> = {},
    ): AttendanceApprovalResultItem => ({
      ...base,
      outcome,
      approvalId: null,
      version: null,
      currentHash: null,
      exceptionIds: null,
      separationOverride: false,
      ...extra,
    });

    // Never one's own attendance (no override). Only the current link precedes visibility (the
    // approved order); a history or unverified refusal never reveals an item the caller cannot see.
    const basis = selfBasis(s.self, item.personId, unattributed);
    if (basis === 'current') {
      await this.denied(tx, auth, item, 'self_approval', basis);
      return { result: out('SELF_APPROVAL'), protected: false };
    }
    const f = await this.facts(tx, s, item);
    // P4-D32 (Owner, PR #60): volunteer service is approved in Phase 5 only, and a volunteer
    // assignment-day is indistinguishable from one that does not exist (the same per-item
    // NOT_FOUND and the same audit). The database guard refuses it independently.
    if (!f.visible || f.volunteer) {
      await this.denied(tx, auth, item, 'attendance_approval_scope');
      return { result: out('NOT_FOUND'), protected: false };
    }
    if (basis !== null) {
      await this.denied(tx, auth, item, 'self_approval', basis);
      return { result: out('SELF_APPROVAL'), protected: f.protected };
    }
    const done = (r: AttendanceApprovalResultItem) => ({ result: r, protected: f.protected });
    const recomputePending = async () =>
      (
        await tx.$queryRaw<{ pending: boolean }[]>`
          SELECT attendance_approval_recompute_pending(${item.personId}::uuid, ${item.date}::date) AS pending`
      )[0]?.pending === true;

    const existing = await lockApproval(tx, item);
    if (existing && existing.status !== 'PENDING') {
      if (existing.status !== decision) return done(out('APPROVAL_STATE'));
      if (existing.derivation_hash === item.derivationHash && f.hash === item.derivationHash) {
        // Owner decision 5 (PR #60): a recorded decision whose Person-day awaits recomputation is
        // not settled; it is never confirmed as ALREADY_* until the consumer has run.
        if (await recomputePending()) return done(out('ATTENDANCE_RECOMPUTE_PENDING'));
        return done(
          out(decision === 'APPROVED' ? 'ALREADY_APPROVED' : 'ALREADY_REJECTED', {
            approvalId: existing.id,
            version: existing.version,
            separationOverride: existing.separation_override_reason !== null,
          }),
        );
      }
    }

    // P4-D28 with D-3: an approver who recorded evidence in this derivation needs an
    // ORGANIZATION override with a reason (never for self-approval, refused above).
    let override: string | null = null;
    if (decision === 'APPROVED') {
      const authored = await tx.$queryRaw<{ authored: boolean }[]>`
        SELECT attendance_approval_authored(${auth.user.id}::uuid, ${item.personId}::uuid,
                                            ${item.date}::date) AS authored`;
      if (authored[0]?.authored === true) {
        const reasonGiven = item.separationOverride;
        if (!s.approve.org || reasonGiven === undefined) {
          await this.denied(tx, auth, item, 'separation_of_duties');
          return done(out('SEPARATION_OF_DUTIES'));
        }
        override = reasonGiven.reason;
      }
    }

    if (f.state !== 'FULL' || f.hash === null || f.version === null) {
      return done(out('ATTENDANCE_NOT_APPROVABLE'));
    }
    if (f.hash !== item.derivationHash) {
      return done(out('ATTENDANCE_CHANGED', { currentHash: f.hash }));
    }
    if (decision === 'APPROVED') {
      const blockers = await tx.$queryRaw<{ id: string; visible: boolean }[]>`
        SELECT x.id, ${exceptionVisibleSql(s.read, 'x', s.tz)} AS visible
        FROM attendance_exceptions x
        WHERE x.id = ANY(attendance_approval_blocker_ids(${item.personId}::uuid, ${item.date}::date,
                                                         ${item.assignmentId}::uuid))
        ORDER BY x.id`;
      if (blockers.length > 0) {
        // D-4: only exceptions the caller may view on their own; never a count of the others.
        return done(
          out('BLOCKING_EXCEPTIONS', {
            exceptionIds: blockers.filter((b) => b.visible).map((b) => b.id),
          }),
        );
      }
    }
    if (await recomputePending()) return done(out('ATTENDANCE_RECOMPUTE_PENDING'));

    const written = await this.write(tx, auth, decision, item, f, existing, reason, override);
    return done(
      out(decision, {
        approvalId: written.id,
        version: written.version,
        separationOverride: override !== null,
      }),
    );
  }

  /** Visibility (coverage on the date, age protection) and the assignment-day, in one statement. */
  private async facts(tx: Tx, s: Scope, item: Item): Promise<Facts> {
    const d = Prisma.sql`${item.date}::date`;
    const rows = await tx.$queryRaw<
      {
        visible: boolean;
        protected: boolean;
        volunteer: boolean;
        state: string | null;
        hash: string | null;
        version: number | null;
      }[]
    >`
      SELECT (p.status <> 'MERGED'
              AND ${minorOkSql(s.minors, Prisma.sql`p.id`, s.today)}
              AND ${assignmentDayCoveredSql(s.approve, 'a', s.tz, d)}) AS visible,
             ${protectedPersonSql(Prisma.sql`p.id`, s.today)} AS protected,
             (g.kind = 'VOLUNTEER') AS volunteer,
             da.derivation_state::text AS state, encode(da.derivation_hash, 'hex') AS hash,
             da.derivation_version AS version
      FROM persons p
      JOIN assignments a ON a.person_id = p.id AND a.id = ${item.assignmentId}::uuid
      JOIN engagements g ON g.id = a.engagement_id
      LEFT JOIN attendance_day_assignments da ON da.person_id = p.id AND da.local_date = ${d}
        AND da.assignment_id = a.id
      WHERE p.id = ${item.personId}::uuid
      FOR NO KEY UPDATE OF p`;
    const r = rows[0];
    if (!r) {
      return {
        visible: false,
        protected: false,
        volunteer: false,
        state: null,
        hash: null,
        version: null,
      };
    }
    return {
      visible: r.visible === true,
      protected: r.protected === true,
      volunteer: r.volunteer === true,
      state: r.state,
      hash: r.hash,
      version: r.version,
    };
  }

  private async write(
    tx: Tx,
    auth: AuthContext,
    decision: Decision,
    item: Item,
    f: Facts,
    existing: ApprovalRow | null,
    reason: string | null,
    override: string | null,
  ): Promise<{ id: string; version: number }> {
    const now = this.clock.now();
    const hash = Buffer.from(item.derivationHash, 'hex');
    let row: { id: string; version: number } | undefined;
    if (existing === null) {
      const rows = await tx.$queryRaw<{ id: string; version: number }[]>`
        INSERT INTO attendance_approvals (id, person_id, local_date, assignment_id, status,
          derivation_hash, derivation_version, decided_by_id, decided_at, decision_reason,
          separation_override_reason, last_action, last_actor_id, last_reason, last_cause,
          last_changed_at, version, created_at, updated_at)
        VALUES (${randomUUID()}::uuid, ${item.personId}::uuid, ${item.date}::date,
          ${item.assignmentId}::uuid, ${decision}::attendance_approval_status, ${hash},
          ${f.version}::smallint, ${auth.user.id}::uuid, ${now}::timestamptz, ${reason},
          ${override}, ${decision}::attendance_approval_action, ${auth.user.id}::uuid, NULL, NULL,
          ${now}::timestamptz, 1, ${now}::timestamptz, ${now}::timestamptz)
        RETURNING id, version`;
      row = rows[0];
    } else {
      const rows = await tx.$queryRaw<{ id: string; version: number }[]>`
        UPDATE attendance_approvals ap SET status = ${decision}::attendance_approval_status,
          derivation_hash = ${hash}, derivation_version = ${f.version}::smallint,
          decided_by_id = ${auth.user.id}::uuid, decided_at = ${now}::timestamptz,
          decision_reason = ${reason}, separation_override_reason = ${override},
          last_action = ${decision}::attendance_approval_action, last_actor_id = ${auth.user.id}::uuid,
          last_reason = NULL, last_cause = NULL, last_changed_at = ${now}::timestamptz,
          version = ap.version + 1, updated_at = ${now}::timestamptz
        WHERE ap.id = ${existing.id}::uuid AND ap.status = 'PENDING'
        RETURNING id, version`;
      row = rows[0];
    }
    if (!row) throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    await this.audit.record(
      {
        action:
          decision === 'APPROVED' ? 'attendance.approval.approved' : 'attendance.approval.rejected',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'attendance_approval', id: row.id },
        ...(reason !== null ? { reason } : {}),
        details: {
          localDate: item.date,
          assignmentId: item.assignmentId,
          version: row.version,
          separationOverride: override !== null,
        },
      },
      tx,
    );
    if (override !== null) {
      await this.audit.record(
        {
          action: 'attendance.approval.separation_override',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'attendance_approval', id: row.id },
          reason: override,
          details: { localDate: item.date, assignmentId: item.assignmentId, version: row.version },
        },
        tx,
      );
    }
    return row;
  }

  /**
   * A replay releases the stored per-item results again, so it needs the caller's current
   * authority over every item it disclosed (IdempotencyService contract): visibility on the date,
   * age protection, and no link to the Person; exception ids must still be viewable. Any change
   * refuses the whole replay (`403`, audited); a replay writes nothing else except the
   * protected-view rows (`replayed: true`).
   */
  private async authorizeReplay(
    tx: Tx,
    auth: AuthContext,
    s: Scope,
    decision: Decision,
    body: AttendanceApprovalResult,
  ): Promise<void> {
    const disclosed = body.results.filter(
      (r) => r.outcome !== 'NOT_FOUND' && r.outcome !== 'SELF_APPROVAL',
    );
    const persons = [...new Set(disclosed.map((r) => r.personId))].sort();
    // The approved lock order (as in `apply`): every Person first, ascending, before `facts`
    // locks them one item at a time in the stored result's order (review M2: no deadlock).
    await tx.$queryRaw`
      SELECT id FROM persons WHERE id = ANY(${persons}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
    const unattributed = await unattributedPersons(tx, persons);
    const protectedItems = new Map<string, number>();
    for (const r of disclosed) {
      const item = {
        personId: r.personId,
        date: r.date,
        assignmentId: r.assignmentId,
        derivationHash: '0'.repeat(64),
      };
      const f = await this.facts(tx, s, item);
      const ids = r.exceptionIds ?? [];
      const stillVisible =
        ids.length === 0 ||
        (
          await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM attendance_exceptions x
            WHERE x.id = ANY(${ids}::uuid[]) AND ${exceptionVisibleSql(s.read, 'x', s.tz)}`
        )[0]?.n === ids.length;
      if (!f.visible || selfBasis(s.self, r.personId, unattributed) !== null || !stillVisible) {
        throw new AccessRefusal('FORBIDDEN', FORBIDDEN_DETAIL, {
          action: 'access.denied',
          details: { required: ['attendance.approve'], where: 'attendance_approval_replay' },
        });
      }
      if (f.protected) protectedItems.set(r.personId, (protectedItems.get(r.personId) ?? 0) + 1);
    }
    await this.auditProtected(
      tx,
      auth,
      decision === 'APPROVED' ? 'approve' : 'reject',
      protectedItems,
      true,
    );
  }

  // -------------------------------------------------------------------------------------
  // Reopen (P4-D18: ORGANIZATION attendance.reopen, a reason, audited)
  // -------------------------------------------------------------------------------------

  reopen(
    auth: AuthContext,
    id: string,
    body: AttendanceApprovalReopen,
  ): Promise<AttendanceApproval> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
          'attendance.reopen',
          'workforce.read_minors',
        ] as const);
        if (!cov['attendance.reopen'].org) {
          throw new AccessRefusal('FORBIDDEN', FORBIDDEN_DETAIL, {
            action: 'access.denied',
            details: { required: ['attendance.reopen'], where: 'attendance_approval_reopen' },
          });
        }
        const tz = await organizationTimeZone(tx);
        const today = localDate(this.clock.now(), tz);
        const owner = await tx.$queryRaw<{ person_id: string }[]>`
          SELECT person_id FROM attendance_approvals WHERE id = ${id}::uuid`;
        const personId = owner[0]?.person_id;
        if (personId === undefined) throw new AccessRefusal('NOT_FOUND', APPROVAL_NOT_FOUND);
        const self = await selfLinks(tx, auth.user.id);
        const basis = selfBasis(self, personId, await unattributedPersons(tx, [personId]));
        const selfRefusal = () =>
          new AccessRefusal(
            'SELF_APPROVAL',
            basis === 'unverified' ? LINK_HISTORY_UNVERIFIED : SELF_APPROVAL_DETAIL,
            {
              action: 'access.denied',
              details: {
                required: ['attendance.reopen'],
                where: 'self_approval',
                basis: basis ?? 'current',
              },
              subject: { type: 'attendance_approval', id },
            },
          );
        if (basis === 'current') throw selfRefusal();
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
        const visibleRows = await tx.$queryRaw<{ visible: boolean; protected: boolean }[]>`
          SELECT (p.status <> 'MERGED'
                  AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`p.id`, today)}) AS visible,
                 ${protectedPersonSql(Prisma.sql`p.id`, today)} AS protected
          FROM persons p WHERE p.id = ${personId}::uuid`;
        if (visibleRows[0]?.visible !== true) {
          throw new AccessRefusal('NOT_FOUND', APPROVAL_NOT_FOUND);
        }
        if (basis !== null) throw selfRefusal();
        const rows = await tx.$queryRaw<ApprovalRow[]>`
          SELECT ${APPROVAL_COLUMNS} FROM attendance_approvals ap WHERE ap.id = ${id}::uuid FOR UPDATE`;
        const row = rows[0];
        if (!row) throw new AccessRefusal('NOT_FOUND', APPROVAL_NOT_FOUND);
        if (row.version !== body.version) {
          throw new AccessRefusal('CONFLICT', 'This approval has changed. Reload and try again.');
        }
        if (row.status !== 'APPROVED' && row.status !== 'REJECTED') {
          throw new AccessRefusal(
            'APPROVAL_STATE',
            'Only an approved or rejected day can be reopened.',
          );
        }
        const now = this.clock.now();
        const updated = await tx.$queryRaw<ApprovalRow[]>`
          UPDATE attendance_approvals ap SET status = 'PENDING', derivation_hash = NULL,
            derivation_version = NULL, decided_by_id = NULL, decided_at = NULL,
            decision_reason = NULL, separation_override_reason = NULL, last_action = 'REOPENED',
            last_actor_id = ${auth.user.id}::uuid, last_reason = ${body.reason}, last_cause = NULL,
            last_changed_at = ${now}::timestamptz, version = ap.version + 1,
            updated_at = ${now}::timestamptz
          WHERE ap.id = ${id}::uuid
          RETURNING ${APPROVAL_COLUMNS}`;
        await this.audit.record(
          {
            action: 'attendance.approval.reopened',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'attendance_approval', id },
            reason: body.reason,
            details: {
              localDate: fromDbDate(row.local_date),
              assignmentId: row.assignment_id,
              previousStatus: row.status,
              // The row no longer holds the earlier decision; its hash stays in the revisions (the
              // audit redactor masks 64-character hex values, so it is not repeated here).
              previousDecidedById: row.decided_by_id,
              version: row.version + 1,
            },
          },
          tx,
        );
        if (visibleRows[0]?.protected === true) {
          await this.auditProtected(tx, auth, 'reopen', new Map([[personId, 1]]));
        }
        return toApproval(updated[0]!);
      },
      { lock: 'shared' },
    );
  }

  // -------------------------------------------------------------------------------------
  // List (attendance.read covering the assignment on each date)
  // -------------------------------------------------------------------------------------

  list(auth: AuthContext, q: AttendanceApprovalListQuery): Promise<AttendanceApprovalList> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
          'attendance.read',
          'workforce.read_minors',
        ] as const);
        assertReaches(cov['attendance.read'], 'attendance.read', 'attendance_approvals');
        const read = cov['attendance.read'];
        const tz = await organizationTimeZone(tx);
        const today = localDate(this.clock.now(), tz);
        const d = Prisma.sql`da.local_date`;
        const program = reliableProgramSql('a', tz, d);
        const cursor = q.cursor
          ? Prisma.sql`AND (da.local_date, da.person_id, da.assignment_id) >
              (${q.cursor.slice(0, 10)}::date, ${q.cursor.slice(11, 47)}::uuid,
               ${q.cursor.slice(48)}::uuid)`
          : Prisma.empty;
        const status = q.status
          ? Prisma.sql`AND coalesce(ap.status::text, 'PENDING') = ${q.status}`
          : Prisma.empty;
        const programFilter = q.programId
          ? Prisma.sql`AND ${program} = ${q.programId}::uuid`
          : Prisma.empty;
        // Phase 4.8 A1 (G2): one more predicate on the same scoped query. A hidden Person yields
        // the same empty page as a Person without records (no count, error or timing branch).
        const personFilter = q.personId
          ? Prisma.sql`AND da.person_id = ${q.personId}::uuid`
          : Prisma.empty;
        const rows = await tx.$queryRaw<
          (Partial<ApprovalRow> & {
            day_person_id: string;
            day_date: Date;
            day_assignment_id: string;
            program_id: string | null;
            state: string;
            current_hash: string | null;
            approval_id: string | null;
            protected: boolean;
            recompute_pending: boolean;
            settled: boolean;
          })[]
        >`
          SELECT da.person_id AS day_person_id, da.local_date AS day_date,
                 da.assignment_id AS day_assignment_id, ${program} AS program_id,
                 da.derivation_state::text AS state,
                 CASE WHEN da.derivation_state = 'FULL' THEN encode(da.derivation_hash, 'hex') END
                   AS current_hash,
                 ap.id AS approval_id, ${APPROVAL_COLUMNS},
                 ${protectedPersonSql(Prisma.sql`da.person_id`, today)} AS protected,
                 attendance_approval_recompute_pending(da.person_id, da.local_date)
                   AS recompute_pending,
                 coalesce(${approvalSettledSql('ap', 'da')}, false) AS settled
          FROM attendance_day_assignments da
          JOIN persons p ON p.id = da.person_id AND p.status <> 'MERGED'
          JOIN assignments a ON a.id = da.assignment_id AND a.person_id = da.person_id
          JOIN engagements g ON g.id = a.engagement_id AND g.kind <> 'VOLUNTEER'
          LEFT JOIN attendance_approvals ap ON ap.person_id = da.person_id
            AND ap.local_date = da.local_date AND ap.assignment_id = da.assignment_id
          WHERE da.local_date BETWEEN ${q.from}::date AND ${q.to}::date
            AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`da.person_id`, today)}
            AND ${assignmentDayCoveredSql(read, 'a', tz, d)}
            ${status} ${programFilter} ${personFilter} ${cursor}
          ORDER BY da.local_date, da.person_id, da.assignment_id
          LIMIT ${q.limit + 1}`;
        const page = rows.slice(0, q.limit);
        const protectedItems = new Map<string, number>();
        for (const r of page) {
          if (r.protected) {
            protectedItems.set(r.day_person_id, (protectedItems.get(r.day_person_id) ?? 0) + 1);
          }
        }
        await this.auditProtected(tx, auth, 'list', protectedItems);
        const last = page[page.length - 1];
        return {
          items: page.map((r) => {
            const approval =
              r.approval_id === null
                ? null
                : toApproval({ ...(r as ApprovalRow), id: r.approval_id });
            return {
              personId: r.day_person_id,
              date: fromDbDate(r.day_date),
              assignmentId: r.day_assignment_id,
              programId: r.program_id,
              derivationState:
                r.state as AttendanceApprovalList['items'][number]['derivationState'],
              derivationHash: r.current_hash,
              approvalStatus: approval?.status ?? 'PENDING',
              approval,
              recomputePending: r.recompute_pending === true,
              settled: r.settled === true,
            };
          }),
          nextCursor:
            rows.length > q.limit && last
              ? `${fromDbDate(last.day_date)}.${last.day_person_id}.${last.day_assignment_id}`
              : null,
        };
      },
      { lock: 'shared' },
    );
  }

  // -------------------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------------------

  /** One minimal row per protected Person (no dates, assignments or hashes); `503` on failure. */
  private async auditProtected(
    tx: Tx,
    auth: AuthContext,
    operation: 'approve' | 'reject' | 'reopen' | 'list',
    counts: ReadonlyMap<string, number>,
    replayed = false,
  ): Promise<void> {
    try {
      for (const personId of [...counts.keys()].sort()) {
        await this.audit.record(
          {
            action: 'attendance.approval.protected_viewed',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person', id: personId },
            details: {
              view: 'attendance_approvals',
              operation,
              items: counts.get(personId)!,
              ...(replayed ? { replayed: true } : {}),
            },
          },
          tx,
        );
      }
    } catch {
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
  }

  /** A per-item refusal, audited in the transaction (the batch itself succeeds). */
  private async denied(
    tx: Tx,
    auth: AuthContext,
    item: Item,
    where: string,
    basis?: 'current' | 'history' | 'unverified',
  ): Promise<void> {
    await this.audit.record(
      {
        action: 'access.denied',
        outcome: 'DENIED',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person', id: item.personId },
        details: {
          required: ['attendance.approve'],
          where,
          localDate: item.date,
          assignmentId: item.assignmentId,
          ...(basis ? { basis } : {}),
        },
      },
      tx,
    );
  }
}

async function lockApproval(tx: Tx, item: Item): Promise<ApprovalRow | null> {
  const rows = await tx.$queryRaw<ApprovalRow[]>`
    SELECT ${APPROVAL_COLUMNS} FROM attendance_approvals ap
    WHERE ap.person_id = ${item.personId}::uuid AND ap.local_date = ${item.date}::date
      AND ap.assignment_id = ${item.assignmentId}::uuid
    FOR UPDATE`;
  return rows[0] ?? null;
}

function toApproval(r: ApprovalRow): AttendanceApproval {
  return {
    id: r.id,
    personId: r.person_id,
    date: fromDbDate(r.local_date),
    assignmentId: r.assignment_id,
    status: r.status,
    derivationHash: r.derivation_hash,
    decidedByUserId: r.decided_by_id,
    decidedAt: r.decided_at?.toISOString() ?? null,
    decisionReason: r.decision_reason,
    separationOverride: r.separation_override_reason !== null,
    lastAction: r.last_action,
    lastCause: r.last_cause as AttendanceApproval['lastCause'],
    lastChangedAt: r.last_changed_at.toISOString(),
    version: r.version,
  };
}
