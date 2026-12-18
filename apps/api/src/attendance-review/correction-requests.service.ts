import { Injectable } from '@nestjs/common';
import {
  ATTENDANCE_CORRECTION_OPEN_MAX,
  type AttendanceCorrectionCreate,
  type AttendanceCorrectionList,
  type AttendanceCorrectionListQuery,
  type AttendanceCorrectionReject,
  type AttendanceCorrectionRequest,
  attendanceCorrectionRequestSchema,
  type AttendanceCorrectionVersion,
  type MyAttendanceCorrectionList,
  type MyAttendanceCorrectionListQuery,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { linkedPersonId, NOT_LINKED } from '../notifications/self-link.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { assignmentValidOnDateSql } from '../attendance-read/attendance-read-access.js';
import {
  assertReaches,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
  reaches,
} from '../workforce/scope-coverage.js';
import { allAssignmentsCoveredSql, personInProgramOnDateSql } from './review-scope.js';
import { DeniedRead, organizationTimeZone, SELF_DECISION } from './review-shared.js';
import {
  LINK_HISTORY_UNVERIFIED,
  selfBasis,
  selfLinks,
  unattributedPersons,
} from './self-links.js';

type Tx = Prisma.TransactionClient;

/** The generic refusal for a missing, hidden, protected or uncovered request (identical). */
export const REQUEST_NOT_FOUND = 'No correction request with this ID.';
const INVALID_SUBJECT =
  'The attendance record named in the request is not one of yours on that date.';
const PHYSICAL = ['CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END'];
const UNAVAILABLE = 'Attendance is temporarily unavailable. Try again later.';

export interface RequestRow {
  id: string;
  person_id: string;
  requested_by_user_id: string;
  local_date: Date;
  kind: AttendanceCorrectionRequest['kind'];
  proposed: AttendanceCorrectionRequest['proposed'];
  reason: string;
  status: AttendanceCorrectionRequest['status'];
  version: number;
  created_at: Date;
  withdrawn_at: Date | null;
  decided_at: Date | null;
  decision_reason: string | null;
  decided_by_id: string | null;
  basis_head_event_id: string | null;
  /** Age-protected on the reader's today (reviewer list only; never returned). */
  protected?: boolean;
}

const COLUMNS = Prisma.sql`r.id, r.person_id, r.requested_by_user_id, r.local_date,
  r.kind::text AS kind, r.proposed, r.reason, r.status::text AS status, r.version, r.created_at,
  r.withdrawn_at, r.decided_at, r.decision_reason, r.decided_by_id, r.basis_head_event_id`;

/** The dates whose assignments a request concerns (its date; D1 on that date). */
const requestDates = (r: string) => Prisma.sql`SELECT ${Prisma.raw(r)}.local_date AS d`;

/**
 * Batch 4.6-min A: employee attendance correction requests (API-CONTRACTS §8; P4-D19;
 * OPEN-DECISIONS §0o D4, D5; PERMISSIONS-AND-SCOPES §4).
 *
 * - **Submit and withdraw** are SELF: the account's currently linked Person, with a SELF
 *   `attendance.read` grant. Submitting locks the Person row and counts SUBMITTED requests
 *   (at most {@link ATTENDANCE_CORRECTION_OPEN_MAX}, D5; a database trigger enforces it again).
 *   Every id a request names must be the requester's own on that date, or the request is the
 *   same `400` as for a missing one (nothing about other Persons is revealed).
 * - **List and reject** need `attendance.manage` covering every assignment of the Person in
 *   effect on the request's date, or ORGANIZATION scope (D1); age-protected Persons also need
 *   `workforce.read_minors`; both in SQL.
 * - **Never the requester** (no override, not even ORGANIZATION or the Owner): the deciding
 *   account must differ from the requesting one and must not be linked to the Person
 *   (`403 SELF_APPROVAL`, audited); a trigger refuses the same.
 * - **Accept** is Batch 4.6-min B (correction-acceptance.service.ts); it shares
 *   {@link lockDecision} with reject.
 */
@Injectable()
export class CorrectionRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly mutations: AccessMutations,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------------------
  // SELF: submit and withdraw
  // -------------------------------------------------------------------------------------

  create(
    auth: AuthContext,
    body: AttendanceCorrectionCreate,
    key: string | null,
  ): Promise<{ status: number; body: AttendanceCorrectionRequest; replayed: boolean }> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) =>
        this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: 'POST /me/attendance/correction-requests',
            body,
          },
          (stored) => attendanceCorrectionRequestSchema.parse(stored),
          async () => ({ status: 201, body: await this.submit(tx, auth, grants, body) }),
        ),
      { lock: 'shared' },
    );
  }

  private async submit(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    body: AttendanceCorrectionCreate,
  ): Promise<AttendanceCorrectionRequest> {
    const personId = await this.selfPerson(tx, auth, grants);
    await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
    const now = this.clock.now();
    const tz = await organizationTimeZone(tx);
    const today = localDate(now, tz);
    if (body.localDate > today) {
      throw invalid('localDate', 'The date must be today or earlier.');
    }
    const inEffect = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM assignments a WHERE a.person_id = ${personId}::uuid
                     AND ${assignmentValidOnDateSql('a', body.localDate)}) AS ok`;
    if (inEffect[0]?.ok !== true) {
      throw new AccessRefusal('ASSIGNMENT_NOT_IN_EFFECT', 'You had no assignment on that date.');
    }
    await this.checkProposal(tx, personId, body, now, tz);

    const open = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_correction_requests
      WHERE person_id = ${personId}::uuid AND status = 'SUBMITTED'`;
    if ((open[0]?.n ?? 0) >= ATTENDANCE_CORRECTION_OPEN_MAX) {
      throw new AccessRefusal(
        'CORRECTION_REQUEST_LIMIT',
        `You already have ${ATTENDANCE_CORRECTION_OPEN_MAX} open correction requests. Withdraw one or wait for a decision.`,
      );
    }
    // B-6 (A10, A11): a WRONG_TIME request records the chain head it was made against; accept
    // refuses it once the head has changed (`409 CORRECTION_REQUEST_STALE`).
    const basis =
      body.kind === 'WRONG_TIME'
        ? Prisma.sql`(attendance_event_effective(${body.proposed.eventId}::uuid)).head_id`
        : Prisma.sql`NULL::uuid`;
    const rows = await tx.$queryRaw<RequestRow[]>`
      INSERT INTO attendance_correction_requests AS r (id, person_id, requested_by_user_id,
        local_date, kind, proposed, reason, basis_head_event_id, created_at, updated_at)
      VALUES (${uuid7(now.getTime())}::uuid, ${personId}::uuid, ${auth.user.id}::uuid, ${body.localDate}::date,
        ${body.kind}::attendance_correction_kind, ${JSON.stringify(body.proposed)}::jsonb,
        ${body.reason}, ${basis}, ${now}::timestamptz, ${now}::timestamptz)
      RETURNING ${COLUMNS}`;
    const row = rows[0]!;
    await this.audit.record(
      {
        action: 'attendance.correction_request.submitted',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'attendance_correction_request', id: row.id },
        reason: body.reason,
        details: { kind: body.kind, localDate: body.localDate },
      },
      tx,
    );
    return toRequest(row, true);
  }

  withdraw(
    auth: AuthContext,
    id: string,
    body: AttendanceCorrectionVersion,
  ): Promise<AttendanceCorrectionRequest> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const personId = await this.selfPerson(tx, auth, grants);
        // Only the requesting account, still linked to the same Person; anything else is 404.
        const mine = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM attendance_correction_requests
          WHERE id = ${id}::uuid AND person_id = ${personId}::uuid
            AND requested_by_user_id = ${auth.user.id}::uuid`;
        if (mine.length === 0) throw new AccessRefusal('NOT_FOUND', REQUEST_NOT_FOUND);
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
        const row = (await lockRow(tx, id))!;
        if (row.version !== body.version) throw stale();
        if (row.status !== 'SUBMITTED') throw closed();
        const now = this.clock.now();
        const updated = await tx.$queryRaw<RequestRow[]>`
          UPDATE attendance_correction_requests r SET status = 'WITHDRAWN',
            withdrawn_at = ${now}::timestamptz, version = r.version + 1, updated_at = ${now}::timestamptz
          WHERE r.id = ${id}::uuid RETURNING ${COLUMNS}`;
        await this.audit.record(
          {
            action: 'attendance.correction_request.withdrawn',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'attendance_correction_request', id },
            details: { version: row.version + 1 },
          },
          tx,
        );
        return toRequest(updated[0]!, true);
      },
      { lock: 'shared' },
    );
  }

  /** The caller's linked Person, with a SELF `attendance.read` grant (the My Attendance rule). */
  private async selfPerson(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
  ): Promise<string> {
    const selfRead = grants.some(
      (g) => g.scopeType === 'SELF' && g.permissions.has('attendance.read'),
    );
    if (!selfRead) {
      throw new AccessRefusal('FORBIDDEN', 'You do not have permission to perform this action.', {
        action: 'access.denied',
        details: { required: ['attendance.read'], where: 'self:attendance_correction_request' },
      });
    }
    const personId = await linkedPersonId(tx, auth.user.id);
    if (personId === null) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
    const active = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED') AS ok`;
    if (active[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
    return personId;
  }

  /** Every id must be the requester's own, on the request's date (D4); instants in the past. */
  private async checkProposal(
    tx: Tx,
    personId: string,
    body: AttendanceCorrectionCreate,
    now: Date,
    tz: string,
  ): Promise<void> {
    const pastOnDate = (field: string, at: string) => {
      const instant = new Date(at);
      if (instant.getTime() >= now.getTime()) {
        throw invalid(`proposed.${field}`, 'The time must be in the past.');
      }
      if (localDate(instant, tz) !== body.localDate) {
        throw invalid(`proposed.${field}`, 'The time must be on the date of the request.');
      }
    };
    const ownEvent = async (eventId: string, physicalOnly: boolean) => {
      const rows = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM attendance_events e
          WHERE e.id = ${eventId}::uuid AND e.person_id = ${personId}::uuid
            AND e.local_date = ${body.localDate}::date
            AND ${physicalOnly ? Prisma.sql`e.type::text = ANY(${PHYSICAL}::text[])` : Prisma.sql`TRUE`}) AS ok`;
      if (rows[0]?.ok !== true) throw invalid('proposed.eventId', INVALID_SUBJECT);
    };
    switch (body.kind) {
      case 'MISSING_PUNCH':
        pastOnDate('occurredAt', body.proposed.occurredAt);
        return;
      case 'WRONG_TIME': {
        await ownEvent(body.proposed.eventId, true);
        // Batch 4.6-min B: voided evidence has nothing to correct (its basis would be the VOID).
        const live = await tx.$queryRaw<{ voided: boolean }[]>`
          SELECT (attendance_event_effective(${body.proposed.eventId}::uuid)).voided AS voided`;
        if (live[0]?.voided !== false) {
          throw new AccessRefusal('EVENT_VOIDED', 'This attendance record was voided.');
        }
        pastOnDate('correctedOccurredAt', body.proposed.correctedOccurredAt);
        return;
      }
      case 'WRONG_ASSIGNMENT': {
        const rows = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM assignments a
            WHERE a.id = ${body.proposed.assignmentId}::uuid AND a.person_id = ${personId}::uuid
              AND ${assignmentValidOnDateSql('a', body.localDate)}) AS ok`;
        if (rows[0]?.ok !== true) throw invalid('proposed.assignmentId', INVALID_SUBJECT);
        if (body.proposed.eventId) await ownEvent(body.proposed.eventId, false);
        return;
      }
      case 'OTHER':
        return;
    }
  }

  /**
   * Phase 4.8 A1 (G3): the caller's own requests, newest first (read only).
   *
   * Same rule as withdraw: SELF `attendance.read`, the linked Person, and only requests this
   * account made for that Person. Requests by another account ever linked to the Person, and
   * the caller's requests for a Person it is no longer linked to, are not listed. The decider is
   * never named (P4-D19). One transaction under the shared access lock, so grants and the link
   * are current; an age-protected Person's own read is recorded like the day view's (SELF
   * included), and a failed audit write is a generic `503` with nothing released.
   */
  listMine(
    auth: AuthContext,
    q: MyAttendanceCorrectionListQuery,
  ): Promise<MyAttendanceCorrectionList> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const personId = await this.selfPerson(tx, auth, grants);
        const after = q.cursor ? { at: q.cursor.slice(0, 24), id: q.cursor.slice(25) } : null;
        // Millisecond keyset: the cursor carries the millisecond instant the response shows.
        const at = Prisma.sql`date_trunc('milliseconds', r.created_at)`;
        const rows = await tx.$queryRaw<RequestRow[]>`
          SELECT ${COLUMNS} FROM attendance_correction_requests r
          WHERE r.person_id = ${personId}::uuid
            AND r.requested_by_user_id = ${auth.user.id}::uuid
            AND ${q.status ? Prisma.sql`r.status = ${q.status}::attendance_correction_status` : Prisma.sql`TRUE`}
            AND ${after ? Prisma.sql`(${at}, r.id) < (${after.at}::timestamptz, ${after.id}::uuid)` : Prisma.sql`TRUE`}
          ORDER BY ${at} DESC, r.id DESC
          LIMIT ${q.limit + 1}`;
        const page = rows.slice(0, q.limit);
        if (page.length > 0) {
          try {
            const tz = await organizationTimeZone(tx);
            const today = localDate(this.clock.now(), tz);
            const prot = await tx.$queryRaw<{ protected: boolean }[]>`
              SELECT ${protectedPersonSql(Prisma.sql`${personId}::uuid`, today)} AS protected`;
            if (prot[0]?.protected === true) {
              await this.audit.record(
                {
                  action: 'attendance.correction_request.protected_viewed',
                  outcome: 'SUCCESS',
                  actor: { type: 'USER', userId: auth.user.id },
                  subject: { type: 'person', id: personId },
                  details: {
                    view: 'attendance_correction_requests',
                    operation: 'own_list',
                    items: page.length,
                  },
                },
                tx,
              );
            }
          } catch {
            throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
          }
        }
        const last = page[page.length - 1];
        return {
          items: page.map((r) => toRequest(r, true)),
          nextCursor:
            rows.length > q.limit && last
              ? `${new Date(Math.floor(last.created_at.getTime())).toISOString()}.${last.id}`
              : null,
        };
      },
      { lock: 'shared' },
    );
  }

  // -------------------------------------------------------------------------------------
  // Reviewers: list and reject
  // -------------------------------------------------------------------------------------

  async list(
    auth: AuthContext,
    q: AttendanceCorrectionListQuery,
  ): Promise<AttendanceCorrectionList> {
    const { result, reads } = await this.listSnapshot(auth, q);
    if (reads.length > 0) await this.auditProtected(auth, reads);
    return result;
  }

  private async listSnapshot(
    auth: AuthContext,
    q: AttendanceCorrectionListQuery,
  ): Promise<{ result: AttendanceCorrectionList; reads: { id: string; person_id: string }[] }> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          const grants = await this.authz.loadGrants(auth.user.id, tx);
          const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
            'attendance.manage',
            'workforce.read_minors',
          ] as const);
          const manage = cov['attendance.manage'];
          if (!reaches(manage)) {
            throw new DeniedRead('attendance.manage', 'attendance_correction_requests');
          }
          const tz = await organizationTimeZone(tx);
          const today = localDate(this.clock.now(), tz);
          const after = q.cursor ? q.cursor.split('.') : null;
          const rows = await tx.$queryRaw<RequestRow[]>`
            SELECT ${COLUMNS}, ${protectedPersonSql(Prisma.sql`r.person_id`, today)} AS protected
            FROM attendance_correction_requests r
            JOIN persons p ON p.id = r.person_id AND p.status <> 'MERGED'
            WHERE r.status = ${q.status}::attendance_correction_status
              AND ${q.from ? Prisma.sql`r.local_date >= ${q.from}::date` : Prisma.sql`TRUE`}
              AND ${q.to ? Prisma.sql`r.local_date <= ${q.to}::date` : Prisma.sql`TRUE`}
              AND ${
                q.programId
                  ? personInProgramOnDateSql(
                      Prisma.sql`r.person_id`,
                      Prisma.sql`r.local_date`,
                      q.programId,
                      tz,
                      manage,
                    )
                  : Prisma.sql`TRUE`
              }
              AND ${
                after
                  ? Prisma.sql`(r.local_date, r.id) > (${after[0]}::date, ${after[1]}::uuid)`
                  : Prisma.sql`TRUE`
              }
              AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`r.person_id`, today)}
              AND ${allAssignmentsCoveredSql(manage, Prisma.sql`r.person_id`, requestDates('r'), tz)}
            ORDER BY r.local_date, r.id
            LIMIT ${q.limit + 1}`;
          const page = rows.slice(0, q.limit);
          const last = page[page.length - 1];
          return {
            result: {
              items: page.map((r) => toRequest(r, false)),
              nextCursor:
                rows.length > q.limit && last ? `${fromDbDate(last.local_date)}.${last.id}` : null,
            },
            reads: page
              .filter((r) => r.protected === true)
              .map((r) => ({ id: r.id, person_id: r.person_id })),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    } catch (e) {
      if (!(e instanceof DeniedRead)) throw e;
      await this.audit.record({
        action: 'access.denied',
        outcome: 'DENIED',
        actor: { type: 'USER', userId: auth.user.id },
        details: { required: [e.permission], where: e.where },
      });
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
  }

  /**
   * Owner decision on PR #56, item 5 (the pattern of the exception queue and the day view): a
   * successful list that returns requests of an age-protected Person is audited before the
   * response is released. Under the shared access lock (grant and link changes take it
   * exclusively) the requests are revalidated with current grants and the same SQL as the list
   * (D1 coverage on the request's date, age protection), then one
   * `attendance.correction_request.protected_viewed` event is written per protected Person:
   * actor, subject Person, `{ view, operation, items }`. No request ids, dates, kinds, reasons
   * or times. A failed revalidation or audit write is a generic `503`; nothing is released.
   */
  private async auditProtected(
    auth: AuthContext,
    reads: readonly { id: string; person_id: string }[],
  ): Promise<void> {
    try {
      await this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
            'attendance.manage',
            'workforce.read_minors',
          ] as const);
          const manage = cov['attendance.manage'];
          const tz = await organizationTimeZone(tx);
          const today = localDate(this.clock.now(), tz);
          const ids = reads.map((r) => r.id);
          const still = reaches(manage)
            ? await tx.$queryRaw<{ id: string }[]>`
                SELECT r.id FROM attendance_correction_requests r
                JOIN persons p ON p.id = r.person_id AND p.status <> 'MERGED'
                WHERE r.id = ANY(${ids}::uuid[])
                  AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`r.person_id`, today)}
                  AND ${allAssignmentsCoveredSql(manage, Prisma.sql`r.person_id`, requestDates('r'), tz)}`
            : [];
          if (still.length !== ids.length) {
            throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
          }
          const counts = new Map<string, number>();
          for (const r of reads) counts.set(r.person_id, (counts.get(r.person_id) ?? 0) + 1);
          for (const personId of [...counts.keys()].sort()) {
            await this.audit.record(
              {
                action: 'attendance.correction_request.protected_viewed',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'person', id: personId },
                details: {
                  view: 'attendance_correction_requests',
                  operation: 'list',
                  items: counts.get(personId)!,
                },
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

  reject(
    auth: AuthContext,
    id: string,
    body: AttendanceCorrectionReject,
  ): Promise<AttendanceCorrectionRequest> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const { row, personId, today } = await lockDecision(
          tx,
          auth,
          grants,
          id,
          body.version,
          this.clock.now(),
        );
        const now = this.clock.now();
        const updated = await tx.$queryRaw<RequestRow[]>`
          UPDATE attendance_correction_requests r SET status = 'REJECTED',
            decided_by_id = ${auth.user.id}::uuid, decision_reason = ${body.reason},
            decided_at = ${now}::timestamptz, version = r.version + 1, updated_at = ${now}::timestamptz
          WHERE r.id = ${id}::uuid RETURNING ${COLUMNS}`;
        await this.audit.record(
          {
            action: 'attendance.correction_request.rejected',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'attendance_correction_request', id },
            reason: body.reason,
            details: {
              kind: row.kind,
              localDate: fromDbDate(row.local_date),
              version: row.version + 1,
            },
          },
          tx,
        );
        // PR #56 final closure, review F5: the response releases the request of the Person, so
        // when that Person is age-protected today it is also a protected read, recorded
        // separately (the rejection audit above is unchanged). Same transaction: authorization
        // (`decidable()`, under the shared access lock and the row locks) is already current.
        // A failed write rolls the rejection back and is a generic 503: nothing is released.
        try {
          const prot = await tx.$queryRaw<{ protected: boolean }[]>`
            SELECT ${protectedPersonSql(Prisma.sql`${personId}::uuid`, today)} AS protected`;
          if (prot[0]?.protected === true) {
            await this.audit.record(
              {
                action: 'attendance.correction_request.protected_viewed',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'person', id: personId },
                details: { view: 'attendance_correction_requests', operation: 'reject', items: 1 },
              },
              tx,
            );
          }
        } catch {
          throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
        }
        return toRequest(updated[0]!, false);
      },
      { lock: 'shared' },
    );
  }
}

/** What a decider may act on: the locked request and the decider's coverage (reject and accept). */
export interface Decision {
  readonly row: RequestRow;
  readonly personId: string;
  readonly manage: Coverage;
  readonly tz: string;
  readonly today: string;
}

/**
 * The decision preamble shared by reject and accept (the Batch A order, review F4): `attendance.manage`
 * reaching anything, the request (`404`), never the requester or an account ever linked to the Person
 * (`403 SELF_APPROVAL`, audited; history and unverifiable links fail closed and never reveal a request
 * the caller cannot see), the Person row (`FOR NO KEY UPDATE`) and the request row (`FOR UPDATE`), D1
 * coverage and age protection (`404`), the version (`409 CONFLICT`) and the state
 * (`409 CORRECTION_REQUEST_STATE`).
 */
export async function lockDecision(
  tx: Tx,
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
  id: string,
  version: number,
  now: Date,
  /**
   * Authority only, for replaying a stored acceptance (pre-merge review L1): every check below
   * runs in the same order, but not the row lock, the version or the state, which the decision
   * itself changed. The returned `row` is read without a lock.
   */
  options: { readonly replay?: boolean } = {},
): Promise<Decision> {
  const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
    'attendance.manage',
    'workforce.read_minors',
  ] as const);
  const manage = cov['attendance.manage'];
  assertReaches(manage, 'attendance.manage', 'attendance_correction_request');
  const owner = await tx.$queryRaw<{ person_id: string; requested_by_user_id: string }[]>`
    SELECT person_id, requested_by_user_id FROM attendance_correction_requests
    WHERE id = ${id}::uuid`;
  const o = owner[0];
  if (!o) throw new AccessRefusal('NOT_FOUND', REQUEST_NOT_FOUND);
  // Never the requester: neither the requesting account nor an account linked to the
  // Person (PERMISSIONS-AND-SCOPES §4; no override, whatever the caller's scope).
  // D3 with history: an account ever linked to the Person, or one whose link history
  // cannot be verified, is refused too (self-links.ts).
  const tz = await organizationTimeZone(tx);
  const today = localDate(now, tz);
  const decidable = async (): Promise<boolean> => {
    const ok = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT (p.status <> 'MERGED'
              AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`r.person_id`, today)}
              AND ${allAssignmentsCoveredSql(manage, Prisma.sql`r.person_id`, requestDates('r'), tz)}) AS ok
      FROM attendance_correction_requests r JOIN persons p ON p.id = r.person_id
      WHERE r.id = ${id}::uuid`;
    return ok[0]?.ok === true;
  };
  const self = await selfLinks(tx, auth.user.id);
  const requester = o.requested_by_user_id === auth.user.id;
  const basis = requester
    ? 'requester'
    : selfBasis(self, o.person_id, await unattributedPersons(tx, [o.person_id]));
  if (basis !== null) {
    // Review F4: the requester and the current link come first (the approved order); a
    // history or unverified refusal never reveals a request the caller cannot see.
    if ((basis === 'history' || basis === 'unverified') && !(await decidable())) {
      throw new AccessRefusal('NOT_FOUND', REQUEST_NOT_FOUND);
    }
    throw new AccessRefusal(
      'SELF_APPROVAL',
      basis === 'unverified' ? LINK_HISTORY_UNVERIFIED : SELF_DECISION,
      {
        action: 'access.denied',
        details: { required: ['attendance.manage'], where: 'self_decision', basis },
        subject: { type: 'attendance_correction_request', id },
      },
    );
  }
  if (options.replay) {
    if (!(await decidable())) throw new AccessRefusal('NOT_FOUND', REQUEST_NOT_FOUND);
    const rows = await tx.$queryRaw<RequestRow[]>`
      SELECT ${COLUMNS} FROM attendance_correction_requests r WHERE r.id = ${id}::uuid`;
    return { row: rows[0]!, personId: o.person_id, manage, tz, today };
  }
  await tx.$queryRaw`SELECT id FROM persons WHERE id = ${o.person_id}::uuid FOR NO KEY UPDATE`;
  const row = (await lockRow(tx, id))!;
  if (!(await decidable())) throw new AccessRefusal('NOT_FOUND', REQUEST_NOT_FOUND);
  if (row.version !== version) throw stale();
  if (row.status !== 'SUBMITTED') throw closed();
  return { row, personId: o.person_id, manage, tz, today };
}

async function lockRow(tx: Tx, id: string): Promise<RequestRow | null> {
  const rows = await tx.$queryRaw<RequestRow[]>`
    SELECT ${COLUMNS} FROM attendance_correction_requests r WHERE r.id = ${id}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

function invalid(path: string, message: string): AccessRefusal {
  return new AccessRefusal('VALIDATION_FAILED', 'The correction request is not valid.', undefined, {
    errors: [{ location: 'body', path, code: 'invalid', message }],
  });
}

function stale(): AccessRefusal {
  return new AccessRefusal(
    'CONFLICT',
    'This correction request has changed. Reload and try again.',
  );
}

function closed(): AccessRefusal {
  return new AccessRefusal(
    'CORRECTION_REQUEST_STATE',
    'This correction request has already been withdrawn or decided.',
  );
}

/** The resource; the requester never sees who decided (P4-D19: by role, not by name). */
export function toRequest(r: RequestRow, own: boolean): AttendanceCorrectionRequest {
  return {
    id: r.id,
    personId: r.person_id,
    localDate: fromDbDate(r.local_date),
    kind: r.kind,
    proposed: r.proposed,
    reason: r.reason,
    status: r.status,
    version: r.version,
    submittedAt: r.created_at.toISOString(),
    withdrawnAt: r.withdrawn_at?.toISOString() ?? null,
    decidedAt: r.decided_at?.toISOString() ?? null,
    decisionReason: r.decision_reason,
    decidedByUserId: own ? null : r.decided_by_id,
  };
}
