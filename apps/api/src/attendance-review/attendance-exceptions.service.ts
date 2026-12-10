import { Injectable } from '@nestjs/common';
import type {
  AttendanceExceptionBulkDismiss,
  AttendanceExceptionBulkResult,
  AttendanceExceptionItem,
  AttendanceExceptionList,
  AttendanceExceptionListQuery,
  AttendanceExceptionReopen,
  AttendanceExceptionResolve,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  assertReaches,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
  reaches,
} from '../workforce/scope-coverage.js';
import {
  exceptionCoveredSql,
  exceptionVisibleSql,
  personInProgramOnDateSql,
} from './review-scope.js';
import { DeniedRead, organizationTimeZone, SELF_REVIEW } from './review-shared.js';
import {
  LINK_HISTORY_UNVERIFIED,
  selfBasis,
  type SelfLinks,
  selfLinks,
  unattributedPersons,
} from './self-links.js';

type Tx = Prisma.TransactionClient;
type Grants = Parameters<typeof nonSelf>[0];

/** The generic refusal for a missing, hidden, protected or uncovered exception (identical). */
export const EXCEPTION_NOT_FOUND = 'No attendance exception with this ID.';
const FORBIDDEN_ALL =
  'This exception affects assignments outside your authority. It needs attendance authority over every affected assignment, or organization-wide.';

interface ExceptionRow {
  id: string;
  person_id: string;
  local_date: Date;
  type: AttendanceExceptionItem['type'];
  severity: AttendanceExceptionItem['severity'];
  status: AttendanceExceptionItem['status'];
  version: number;
  owner_program_id: string | null;
  occurrence_id: string | null;
  session_id: string | null;
  event_id: string | null;
  break_id: string | null;
  confirmation_id: string | null;
  details: Record<string, string | number | boolean> | null;
  resolved_by_id: string | null;
  resolution_reason: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
  /** Age-protected today (read for the protected-read audit; never returned). */
  protected?: boolean;
}

/** A row of a successful read that concerns an age-protected Person. */
interface ProtectedRead {
  readonly id: string;
  readonly person_id: string;
}

const UNAVAILABLE = 'Attendance is temporarily unavailable. Try again later.';

interface Decision {
  readonly visible: boolean;
  readonly manageable: boolean;
}

/** Columns of an item (the representation is chosen in {@link toItem}). */
const COLUMNS = Prisma.sql`x.id, x.person_id, x.local_date, x.type::text AS type,
  x.severity::text AS severity, x.status::text AS status, x.version, x.owner_program_id,
  coalesce(x.occurrence_id, (CASE WHEN (x.details->>'occurrenceId') ~
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN (x.details->>'occurrenceId')::uuid END)) AS occurrence_id,
  x.session_id, x.event_id, x.break_id, x.confirmation_id, x.details, x.resolved_by_id,
  x.resolution_reason, x.resolved_at, x.created_at, x.updated_at`;

/**
 * Batch 4.6-min A: attendance exception review (API-CONTRACTS §7; OPEN-DECISIONS §0o D1–D3;
 * ARCHITECTURE §8 lifecycle: OPEN → RESOLVED or DISMISSED with a reason; RESOLVED or DISMISSED
 * → OPEN by reopen; SUPERSEDED only by the derivation).
 *
 * **Reads** evaluate visibility in SQL (D2): ORGANIZATION `attendance.read` sees `FULL` items;
 * PROGRAM and ASSIGNED_PEOPLE readers see an exception only when they cover every affected
 * assignment on every affected date (D1) and it is not an OD-4 type, `SCOPED` (assignment-owned)
 * or `MINIMAL` (Person-level). Age-protected Persons need `workforce.read_minors` in the same
 * statement, so lists, paging and cursors never reveal a hidden row.
 *
 * **Writes** run under the shared access lock (`AccessMutations`, MFA and grants re-read), then
 * lock the Person row (`FOR NO KEY UPDATE`, the lock capture, manual entry and the derivation
 * consumer take) and the exception row (`FOR UPDATE`), and decide everything again inside that
 * transaction. Refusal order: no reach `403`; own Person, now or ever linked (or an unverifiable link
 * history), `403 SELF_ENTRY` (D3, no override; `self-links.ts`);
 * not visible `404`; visible but `attendance.manage` incomplete `403` (audited); version `409
 * CONFLICT`; status `409 EXCEPTION_STATE`. Every change is audited with its reason.
 */
@Injectable()
export class AttendanceExceptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------

  async list(auth: AuthContext, q: AttendanceExceptionListQuery): Promise<AttendanceExceptionList> {
    const { result, reads, full } = await this.snapshot(auth, async (tx) => {
      const { read, minors, tz, today } = await this.readerScope(tx, auth, 'attendance_exceptions');
      // Checkpoint §3.4: a unit-scoped reader lists one program at a time (bounded queries).
      if (!read.org && q.programId === undefined) {
        throw new AppException('VALIDATION_FAILED', {
          detail: 'Choose a program.',
          errors: [
            {
              location: 'query',
              path: 'programId',
              code: 'required',
              message: 'A program is required unless you have organization-wide access.',
            },
          ],
        });
      }
      const after = q.cursor ? q.cursor.split('.') : null;
      const rows = await tx.$queryRaw<ExceptionRow[]>`
          SELECT ${COLUMNS}, ${protectedPersonSql(Prisma.sql`x.person_id`, today)} AS protected
          FROM attendance_exceptions x
          JOIN persons p ON p.id = x.person_id AND p.status <> 'MERGED'
          WHERE x.local_date BETWEEN ${q.from}::date AND ${q.to}::date
            AND x.status = ${q.status}::attendance_exception_status
            AND ${q.type ? Prisma.sql`x.type = ${q.type}::attendance_exception_type` : Prisma.sql`TRUE`}
            AND ${
              q.programId
                ? Prisma.sql`(x.owner_program_id = ${q.programId}::uuid
                    OR (x.owner_program_id IS NULL AND ${personInProgramOnDateSql(
                      Prisma.sql`x.person_id`,
                      Prisma.sql`x.local_date`,
                      q.programId,
                      tz,
                      read,
                    )}))`
                : Prisma.sql`TRUE`
            }
            AND ${
              after
                ? Prisma.sql`(x.local_date, x.id) > (${after[0]}::date, ${after[1]}::uuid)`
                : Prisma.sql`TRUE`
            }
            AND ${minorOkSql(minors, Prisma.sql`x.person_id`, today)}
            AND ${exceptionVisibleSql(read, 'x', tz)}
          ORDER BY x.local_date, x.id
          LIMIT ${q.limit + 1}`;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        result: {
          items: page.map((r) => toItem(r, read)),
          nextCursor:
            rows.length > q.limit && last ? `${fromDbDate(last.local_date)}.${last.id}` : null,
        },
        reads: protectedReads(page),
        full: read.org,
      };
    });
    if (reads.length > 0) await this.auditProtected(auth, 'list', reads, full);
    return result;
  }

  async detail(auth: AuthContext, id: string): Promise<AttendanceExceptionItem> {
    const { result, reads, full } = await this.snapshot(auth, async (tx) => {
      const { read, minors, tz, today } = await this.readerScope(tx, auth, 'attendance_exception');
      const rows = await tx.$queryRaw<ExceptionRow[]>`
          SELECT ${COLUMNS}, ${protectedPersonSql(Prisma.sql`x.person_id`, today)} AS protected
          FROM attendance_exceptions x
          JOIN persons p ON p.id = x.person_id AND p.status <> 'MERGED'
          WHERE x.id = ${id}::uuid
            AND ${minorOkSql(minors, Prisma.sql`x.person_id`, today)}
            AND ${exceptionVisibleSql(read, 'x', tz)}`;
      const row = rows[0];
      if (!row) throw new AppException('NOT_FOUND', { detail: EXCEPTION_NOT_FOUND });
      return { result: toItem(row, read), reads: protectedReads([row]), full: read.org };
    });
    if (reads.length > 0) await this.auditProtected(auth, 'detail', reads, full);
    return result;
  }

  /**
   * Owner decision on the Batch 4.6-min A review, item 4 (the OD-10 pattern of the day view):
   * a successful read that returns an exception of an age-protected Person is audited before
   * the response is released. Under the shared access lock (grant and link changes take it
   * exclusively) the items are revalidated with current grants and the same visibility SQL,
   * (a `FULL` response also needs ORGANIZATION `attendance.read` still: never wider than now),
   * then one `attendance.exception.protected_viewed` event is written per protected Person:
   * actor, subject Person, `{ view, operation, items }`. No exception ids, dates, types,
   * programs or times. A failed revalidation is the generic `404` (detail) or `503` (list);
   * a failed audit write is a generic `503`. No attendance data is released in either case.
   */
  private async auditProtected(
    auth: AuthContext,
    operation: 'list' | 'detail',
    reads: readonly ProtectedRead[],
    /** The items were built `FULL` (ORGANIZATION `attendance.read` in the read snapshot). */
    full: boolean,
  ): Promise<void> {
    try {
      await this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
            'attendance.read',
            'workforce.read_minors',
          ] as const);
          const tz = await organizationTimeZone(tx);
          const today = localDate(this.clock.now(), tz);
          const ids = reads.map((r) => r.id);
          // Never widens (review F3): FULL items need ORGANIZATION attendance.read still.
          const still =
            reaches(cov['attendance.read']) && (!full || cov['attendance.read'].org)
              ? await tx.$queryRaw<{ id: string }[]>`
                SELECT x.id FROM attendance_exceptions x
                JOIN persons p ON p.id = x.person_id AND p.status <> 'MERGED'
                WHERE x.id = ANY(${ids}::uuid[])
                  AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`x.person_id`, today)}
                  AND ${exceptionVisibleSql(cov['attendance.read'], 'x', tz)}`
              : [];
          if (still.length !== ids.length) {
            if (operation === 'detail') throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
            throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
          }
          const counts = new Map<string, number>();
          for (const r of reads) counts.set(r.person_id, (counts.get(r.person_id) ?? 0) + 1);
          for (const personId of [...counts.keys()].sort()) {
            await this.audit.record(
              {
                action: 'attendance.exception.protected_viewed',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'person', id: personId },
                details: { view: 'attendance_exceptions', operation, items: counts.get(personId)! },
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

  /** The reader's coverage; {@link DeniedRead} when `attendance.read` reaches nothing. */
  private async readerScope(tx: Tx, auth: AuthContext, where: string) {
    const grants = await this.authz.loadGrants(auth.user.id, tx);
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.read',
      'workforce.read_minors',
    ] as const);
    if (!reaches(cov['attendance.read'])) throw new DeniedRead('attendance.read', where);
    const tz = await organizationTimeZone(tx);
    return {
      read: cov['attendance.read'],
      minors: cov['workforce.read_minors'],
      tz,
      today: localDate(this.clock.now(), tz),
    };
  }

  /** One READ ONLY, REPEATABLE READ snapshot; a denial is audited after it ends (403). */
  private async snapshot<T>(auth: AuthContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          return work(tx);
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

  // -------------------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------------------

  resolve(
    auth: AuthContext,
    id: string,
    body: AttendanceExceptionResolve,
  ): Promise<AttendanceExceptionItem> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const s = await this.writerScope(tx, auth, grants, 'attendance.manage');
        const row = await this.lockFor(tx, s, id);
        const d = await this.decide(tx, s, row.id);
        if (!d.visible) throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
        if (!d.manageable) throw forbidden(row.id);
        if (row.version !== body.version) {
          throw new AccessRefusal('CONFLICT', 'This exception has changed. Reload and try again.');
        }
        if (row.status !== 'OPEN') throw notInState('open');
        const updated = await this.close(tx, auth, row, body.resolution, body.reason);
        return toItem(updated, s.read);
      },
      { lock: 'shared' },
    );
  }

  reopen(
    auth: AuthContext,
    id: string,
    body: AttendanceExceptionReopen,
  ): Promise<AttendanceExceptionItem> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const s = await this.writerScope(tx, auth, grants, 'attendance.reopen');
        const row = await this.lockFor(tx, s, id);
        const d = await this.decide(tx, s, row.id);
        if (!d.visible) throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
        if (row.version !== body.version) {
          throw new AccessRefusal('CONFLICT', 'This exception has changed. Reload and try again.');
        }
        if (row.status !== 'RESOLVED' && row.status !== 'DISMISSED') {
          throw notInState('resolved or dismissed');
        }
        // Batch 4.6-min B (A12, A13, N1): an exception about a voided session is history, and a
        // MISSING_CLOCK_OUT resolved by an accepted correction request stays resolved (the
        // request repaired the evidence). The database refuses both as well.
        const fixed = await tx.$queryRaw<{ fixed: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM attendance_exceptions x
            JOIN timed_sessions s ON s.status = 'VOID' AND (s.id = x.session_id
              OR s.id = (SELECT b.session_id FROM session_breaks b WHERE b.id = x.break_id))
            WHERE x.id = ${row.id}::uuid
            UNION ALL
            SELECT 1 FROM attendance_exceptions x
            JOIN timed_sessions s ON s.id = x.session_id
            JOIN attendance_correction_requests q ON q.result_event_id = s.end_event_id
            WHERE x.id = ${row.id}::uuid AND x.type = 'MISSING_CLOCK_OUT' AND q.status = 'ACCEPTED'
            UNION ALL
            -- Review finding 2 (F3): a MISSING_CLOCK_IN reopens only while its clock-out is still
            -- a live orphan, on the date of its effective instant, with no other flag OPEN for it.
            SELECT 1 FROM attendance_exceptions x
            WHERE x.id = ${row.id}::uuid AND x.type = 'MISSING_CLOCK_IN' AND (
              NOT attendance_missing_clock_in_applies(x.event_id)
              OR x.local_date <> attendance_local_date(
                   (attendance_event_effective(x.event_id)).effective_at)
              OR EXISTS (SELECT 1 FROM attendance_exceptions o
                         WHERE o.event_id = x.event_id AND o.type = 'MISSING_CLOCK_IN'
                           AND o.status = 'OPEN' AND o.id <> x.id))
          ) AS fixed`;
        if (fixed[0]?.fixed === true) {
          throw new AccessRefusal(
            'EXCEPTION_STATE',
            'This exception cannot be reopened: its attendance evidence has since been corrected.',
          );
        }
        const now = this.clock.now();
        const updated = await tx.$queryRaw<ExceptionRow[]>`
          UPDATE attendance_exceptions x SET status = 'OPEN', resolved_by_id = NULL,
            resolution_reason = NULL, resolved_at = NULL, version = x.version + 1,
            updated_at = ${now}::timestamptz
          WHERE x.id = ${row.id}::uuid RETURNING ${COLUMNS}`;
        await this.audit.record(
          {
            action: 'attendance.exception.reopened',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'attendance_exception', id: row.id },
            reason: body.reason,
            details: {
              type: row.type,
              previousStatus: row.status,
              // The row no longer holds the earlier resolution: it is kept here (ARCHITECTURE §8).
              previousResolvedById: row.resolved_by_id,
              previousResolutionReason: row.resolution_reason,
              previousResolvedAt: row.resolved_at?.toISOString() ?? null,
              version: row.version + 1,
            },
          },
          tx,
        );
        return toItem(updated[0]!, s.read);
      },
      { lock: 'shared' },
    );
  }

  bulkDismiss(
    auth: AuthContext,
    body: AttendanceExceptionBulkDismiss,
  ): Promise<AttendanceExceptionBulkResult> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const s = await this.writerScope(tx, auth, grants, 'attendance.manage');
        const ids = body.items.map((i) => i.id.toLowerCase());
        // Persons first, in ascending order (the approved lock order), then each item.
        const owners = await tx.$queryRaw<{ id: string; person_id: string }[]>`
          SELECT id, person_id FROM attendance_exceptions WHERE id = ANY(${ids}::uuid[])`;
        const personOf = new Map(owners.map((o) => [o.id, o.person_id]));
        const persons = [...new Set(owners.map((o) => o.person_id))].sort();
        if (persons.length > 0) {
          await tx.$queryRaw`
            SELECT id FROM persons WHERE id = ANY(${persons}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
        }
        const unattributed = await unattributedPersons(tx, persons);
        const results: AttendanceExceptionBulkResult['results'] = [];
        for (const item of body.items) {
          const id = item.id.toLowerCase();
          const personId = personOf.get(id);
          if (personId === undefined) {
            results.push({ id, outcome: 'NOT_FOUND', version: null });
            continue;
          }
          // D3: never one's own exception, item by item (a bulk request is no way around it).
          const basis = selfBasis(s.self, personId, unattributed);
          if (basis !== null) {
            // Review F4: only the current link precedes visibility (the approved order); a
            // history or unverified refusal never reveals an item the caller cannot see.
            if (basis !== 'current' && !(await this.decide(tx, s, id)).visible) {
              results.push({ id, outcome: 'NOT_FOUND', version: null });
              continue;
            }
            await this.denied(tx, auth, id, 'self_review', basis);
            results.push({ id, outcome: 'SELF_ENTRY', version: null });
            continue;
          }
          const row = await lockRow(tx, id);
          const d = await this.decide(tx, s, id);
          if (!row || !d.visible) {
            results.push({ id, outcome: 'NOT_FOUND', version: null });
            continue;
          }
          if (!d.manageable) {
            await this.denied(tx, auth, id, 'attendance_exception_all_assignments');
            results.push({ id, outcome: 'FORBIDDEN', version: null });
            continue;
          }
          if (row.version !== item.version) {
            results.push({ id, outcome: 'CONFLICT', version: null });
            continue;
          }
          if (row.status !== 'OPEN') {
            results.push({ id, outcome: 'EXCEPTION_STATE', version: null });
            continue;
          }
          const updated = await this.close(tx, auth, row, 'DISMISSED', body.reason, true);
          results.push({ id, outcome: 'DISMISSED', version: updated.version });
        }
        return { results };
      },
      { lock: 'shared', transaction: { maxWait: 10_000, timeout: 30_000 } },
    );
  }

  // -------------------------------------------------------------------------------------
  // Shared write steps
  // -------------------------------------------------------------------------------------

  private async writerScope(
    tx: Tx,
    auth: AuthContext,
    grants: Grants,
    permission: 'attendance.manage' | 'attendance.reopen',
  ): Promise<WriterScope> {
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.read',
      'attendance.manage',
      'attendance.reopen',
      'workforce.read_minors',
    ] as const);
    if (permission === 'attendance.reopen') {
      // P4-D18: reopening is ORGANIZATION-scoped only.
      if (!cov['attendance.reopen'].org) {
        throw new AccessRefusal('FORBIDDEN', 'You do not have permission to perform this action.', {
          action: 'access.denied',
          details: { required: ['attendance.reopen'], where: 'attendance_exception_reopen' },
        });
      }
    } else {
      assertReaches(cov['attendance.manage'], 'attendance.manage', 'attendance_exception');
    }
    const tz = await organizationTimeZone(tx);
    return {
      read: cov['attendance.read'],
      manage:
        permission === 'attendance.reopen' ? cov['attendance.reopen'] : cov['attendance.manage'],
      minors: cov['workforce.read_minors'],
      tz,
      today: localDate(this.clock.now(), tz),
      self: await selfLinks(tx, auth.user.id),
    };
  }

  /** The Person and exception rows, locked in the approved order; `404` / `403 SELF_ENTRY`. */
  private async lockFor(tx: Tx, s: WriterScope, id: string): Promise<ExceptionRow> {
    const owner = await tx.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM attendance_exceptions WHERE id = ${id}::uuid`;
    const personId = owner[0]?.person_id;
    if (personId === undefined) throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
    const basis = selfBasis(s.self, personId, await unattributedPersons(tx, [personId]));
    if (basis !== null) {
      // Review F4: only the current link precedes visibility (the approved order); a history
      // or unverified refusal never reveals an item the caller cannot see.
      if (basis !== 'current' && !(await this.decide(tx, s, id)).visible) {
        throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
      }
      throw new AccessRefusal(
        'SELF_ENTRY',
        basis === 'unverified' ? LINK_HISTORY_UNVERIFIED : SELF_REVIEW,
        {
          action: 'access.denied',
          details: { required: ['attendance.manage'], where: 'self_review', basis },
          subject: { type: 'attendance_exception', id },
        },
      );
    }
    await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
    const row = await lockRow(tx, id);
    if (!row) throw new AccessRefusal('NOT_FOUND', EXCEPTION_NOT_FOUND);
    return row;
  }

  /** Visibility (D2, with age protection) and write coverage (D1), in one statement. */
  private async decide(tx: Tx, s: WriterScope, id: string): Promise<Decision> {
    const rows = await tx.$queryRaw<{ visible: boolean; manageable: boolean }[]>`
      SELECT (p.status <> 'MERGED'
              AND ${minorOkSql(s.minors, Prisma.sql`x.person_id`, s.today)}
              AND ${exceptionVisibleSql(s.read, 'x', s.tz)}) AS visible,
             ${exceptionCoveredSql(s.manage, 'x', s.tz)} AS manageable
      FROM attendance_exceptions x JOIN persons p ON p.id = x.person_id
      WHERE x.id = ${id}::uuid`;
    return { visible: rows[0]?.visible === true, manageable: rows[0]?.manageable === true };
  }

  private async close(
    tx: Tx,
    auth: AuthContext,
    row: ExceptionRow,
    resolution: 'RESOLVED' | 'DISMISSED',
    reason: string,
    bulk = false,
  ): Promise<ExceptionRow> {
    const now = this.clock.now();
    const updated = await tx.$queryRaw<ExceptionRow[]>`
      UPDATE attendance_exceptions x SET status = ${resolution}::attendance_exception_status,
        resolved_by_id = ${auth.user.id}::uuid, resolution_reason = ${reason},
        resolved_at = ${now}::timestamptz, version = x.version + 1, updated_at = ${now}::timestamptz
      WHERE x.id = ${row.id}::uuid RETURNING ${COLUMNS}`;
    await this.audit.record(
      {
        action:
          resolution === 'RESOLVED'
            ? 'attendance.exception.resolved'
            : 'attendance.exception.dismissed',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'attendance_exception', id: row.id },
        reason,
        details: {
          type: row.type,
          localDate: fromDbDate(row.local_date),
          previousStatus: row.status,
          version: row.version + 1,
          // R-1 (BATCH-4.6MIN-B-DESIGN §14.2): a reviewer's decision about the exception only; it
          // writes no attendance event and never closes a session.
          basis: 'administrative_review',
          ...(bulk ? { bulk: true } : {}),
        },
      },
      tx,
    );
    return updated[0]!;
  }

  private async denied(
    tx: Tx,
    auth: AuthContext,
    id: string,
    where: string,
    basis?: 'current' | 'history' | 'unverified',
  ): Promise<void> {
    await this.audit.record(
      {
        action: 'access.denied',
        outcome: 'DENIED',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'attendance_exception', id },
        details: {
          required: ['attendance.manage'],
          where,
          bulk: true,
          ...(basis ? { basis } : {}),
        },
      },
      tx,
    );
  }
}

interface WriterScope {
  readonly read: Coverage;
  /** `attendance.manage` (resolve, dismiss) or ORGANIZATION `attendance.reopen` (reopen). */
  readonly manage: Coverage;
  readonly minors: Coverage;
  readonly tz: string;
  readonly today: string;
  /** The Persons the caller's account is or was linked to (D3 with history; fails closed). */
  readonly self: SelfLinks;
}

function protectedReads(rows: readonly ExceptionRow[]): ProtectedRead[] {
  return rows
    .filter((r) => r.protected === true)
    .map((r) => ({ id: r.id, person_id: r.person_id }));
}

async function lockRow(tx: Tx, id: string): Promise<ExceptionRow | null> {
  const rows = await tx.$queryRaw<ExceptionRow[]>`
    SELECT ${COLUMNS} FROM attendance_exceptions x WHERE x.id = ${id}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

function forbidden(id: string): AccessRefusal {
  return new AccessRefusal('FORBIDDEN', FORBIDDEN_ALL, {
    action: 'access.denied',
    details: { required: ['attendance.manage'], where: 'attendance_exception_all_assignments' },
    subject: { type: 'attendance_exception', id },
  });
}

function notInState(what: string): AccessRefusal {
  return new AccessRefusal('EXCEPTION_STATE', `This exception is not ${what}.`);
}

/**
 * The representation for the reader (D2). FULL for ORGANIZATION readers; otherwise SCOPED
 * (assignment-owned: no times, subject ids or details) or MINIMAL (Person-level: nothing beyond
 * the identity, type and status of the review item).
 */
export function toItem(r: ExceptionRow, read: Coverage): AttendanceExceptionItem {
  const visibility = read.org ? 'FULL' : r.owner_program_id !== null ? 'SCOPED' : 'MINIMAL';
  const full = visibility === 'FULL';
  const minimal = visibility === 'MINIMAL';
  return {
    id: r.id,
    personId: r.person_id,
    localDate: fromDbDate(r.local_date),
    type: r.type,
    severity: r.severity,
    status: r.status,
    version: r.version,
    visibility,
    ownerProgramId: minimal ? null : r.owner_program_id,
    occurrenceId: minimal ? null : r.occurrence_id,
    sessionId: full ? r.session_id : null,
    eventId: full ? r.event_id : null,
    breakId: full ? r.break_id : null,
    confirmationId: full ? r.confirmation_id : null,
    details: full ? (r.details ?? {}) : null,
    resolvedByUserId: minimal ? null : r.resolved_by_id,
    resolutionReason: minimal ? null : r.resolution_reason,
    resolvedAt: minimal || r.resolved_at === null ? null : r.resolved_at.toISOString(),
    // D2 "no times": the creation instant of a session exception is often a clock-out (review M2).
    createdAt: minimal ? null : r.created_at.toISOString(),
    updatedAt: minimal ? null : r.updated_at.toISOString(),
  };
}
