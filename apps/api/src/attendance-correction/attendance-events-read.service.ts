import { Injectable } from '@nestjs/common';
import type {
  AttendanceEventItem,
  AttendanceEventList,
  AttendanceEventsQuery,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { datesBetween } from '../attendance/policy-resolution.js';
import { authorizeDates, timeZone } from '../attendance-manual/manual-authority.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  coverageFor,
  minorOkSql,
  nonSelf,
  protectedPersonSql,
  reaches,
} from '../workforce/scope-coverage.js';
import { MAX_CORRECTION_MS } from './evidence.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND = 'Person not found.';
const UNAVAILABLE = 'Attendance is temporarily unavailable. Try again later.';
const DAY_MS = 86_400_000;
const REFUSAL = {
  required: 'attendance.read',
  where: 'attendance_events_all_assignments',
  detail:
    'This evidence covers assignments outside your authority. It needs attendance access to every assignment of this Person on those dates, or organization-wide.',
} as const;

interface Row {
  id: string;
  root_id: string;
  type: AttendanceEventItem['type'];
  source: AttendanceEventItem['source'];
  occurred_at: Date;
  received_at: Date;
  local_date: Date;
  actor_user_id: string | null;
  reason: string | null;
  supersedes_event_id: string | null;
  corrected_occurred_at: Date | null;
  void_scope: AttendanceEventItem['voidScope'];
  head_id: string | null;
  voided: boolean | null;
  effective_at: Date | null;
  root_at: Date;
  n: number;
}

/**
 * Batch 4.6-min B: `GET /attendance/people/:personId/events?from&to` (D-4 with the A18 amendment;
 * BATCH-4.6MIN-B-DESIGN §12.1 B-12).
 *
 * Raw evidence across every program of the Person, so stricter than the clipped day view: in one
 * transaction under the shared access lock, `attendance.read` at ORGANIZATION scope or covering
 * **every** assignment in effect on **every** returned date (`403`, audited), the Person reachable
 * and, if age-protected today, `workforce.read_minors` (otherwise the generic `404`). A response
 * holding a protected Person's evidence is audited (`attendance.event.protected_viewed`) in the
 * same transaction before it is released; a failed write is a generic `503`. No device, network
 * or location field is ever returned.
 *
 * Returned: every root (an event that supersedes nothing) whose recorded or effective local date is
 * in the range, each followed by its CORRECTION and VOID chain in order.
 */
@Injectable()
export class AttendanceEventsReadService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  list(
    auth: AuthContext,
    personId: string,
    q: AttendanceEventsQuery,
  ): Promise<AttendanceEventList> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
          'attendance.read',
          'workforce.read_minors',
        ] as const);
        const read = cov['attendance.read'];
        if (!reaches(read)) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'You do not have permission to perform this action.',
            {
              action: 'access.denied',
              details: { required: ['attendance.read'], where: 'attendance_events' },
            },
          );
        }
        const tz = await timeZone(tx);
        const today = localDate(this.clock.now(), tz);
        const visible = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT (EXISTS (SELECT 1 FROM persons WHERE id = ${personId}::uuid AND status <> 'MERGED')
                  AND ${minorOkSql(cov['workforce.read_minors'], Prisma.sql`${personId}::uuid`, today)}) AS ok`;
        if (visible[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
        // Reach first, over the whole range: nothing (not even "no evidence") is revealed about a
        // Person none of whose assignments the caller covers there (`404`).
        await authorizeDates(tx, read, personId, tz, datesBetween(q.from, q.to), REFUSAL, {
          reachOnly: true,
        });
        const rows = await this.load(tx, personId, q, tz);
        // A18: every assignment on every returned date (`403`, audited, when only some are).
        const dates = [...new Set(rows.flatMap((r) => this.rowDates(r, tz)))].sort();
        if (dates.length > 0) await authorizeDates(tx, read, personId, tz, dates, REFUSAL);
        const prot = await tx.$queryRaw<{ p: boolean }[]>`
          SELECT ${protectedPersonSql(Prisma.sql`${personId}::uuid`, today)} AS p`;
        if (prot[0]?.p === true && rows.length > 0) {
          try {
            await this.audit.record(
              {
                action: 'attendance.event.protected_viewed',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'person', id: personId },
                details: { view: 'attendance_events', operation: 'list', items: rows.length },
              },
              tx,
            );
          } catch {
            throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
          }
        }
        return {
          personId,
          from: q.from,
          to: q.to,
          items: rows.map((r) => ({
            id: r.id,
            rootEventId: r.root_id,
            type: r.type,
            source: r.source,
            occurredAt: r.occurred_at.toISOString(),
            receivedAt: r.received_at.toISOString(),
            localDate: fromDbDate(r.local_date),
            actorUserId: r.actor_user_id,
            reason: r.reason,
            supersedesEventId: r.supersedes_event_id,
            correctedOccurredAt: r.corrected_occurred_at?.toISOString() ?? null,
            voidScope: r.void_scope,
            effective:
              r.n === 0 && r.head_id !== null
                ? {
                    headEventId: r.head_id,
                    voided: r.voided === true,
                    effectiveOccurredAt:
                      r.voided === true ? null : (r.effective_at?.toISOString() ?? null),
                  }
                : null,
          })),
        };
      },
      { lock: 'shared' },
    );
  }

  /**
   * The local dates a row puts on show: its own, (roots) its effective date, (corrections) the
   * date of the instant it set, and the date it was received. An intermediate correction can name a date that is neither
   * the root's nor the effective one (moved across midnight and back, or then voided), and the
   * response reveals that instant, so it is authorized like any other returned date (A18).
   */
  private rowDates(r: Row, tz: string): string[] {
    const out = [fromDbDate(r.local_date)];
    if (r.n === 0 && r.effective_at && r.voided !== true) out.push(localDate(r.effective_at, tz));
    if (r.corrected_occurred_at) out.push(localDate(r.corrected_occurred_at, tz));
    // `receivedAt` is returned too: for manual evidence it is when it was recorded (review L2).
    out.push(localDate(r.received_at, tz));
    return out;
  }

  private load(tx: Tx, personId: string, q: AttendanceEventsQuery, tz: string): Promise<Row[]> {
    // Corrections stay within 24 hours of the original, so a root shown by its effective date
    // was recorded at most a day outside the range.
    const lo = new Date(Date.parse(`${q.from}T00:00:00Z`) - 2 * DAY_MS - MAX_CORRECTION_MS);
    const hi = new Date(Date.parse(`${q.to}T00:00:00Z`) + 3 * DAY_MS + MAX_CORRECTION_MS);
    return tx.$queryRaw<Row[]>`
      WITH RECURSIVE roots AS (
        SELECT x.id, x.occurred_at AS root_at, eff.head_id, eff.voided, eff.effective_at
        FROM attendance_events x
        LEFT JOIN LATERAL attendance_event_effective(x.id) eff ON TRUE
        WHERE x.person_id = ${personId}::uuid AND x.supersedes_event_id IS NULL
          AND x.occurred_at BETWEEN ${lo}::timestamptz AND ${hi}::timestamptz
          AND (x.local_date BETWEEN ${q.from}::date AND ${q.to}::date
               OR (eff.effective_at IS NOT NULL AND NOT eff.voided
                   AND (eff.effective_at AT TIME ZONE ${tz})::date BETWEEN ${q.from}::date AND ${q.to}::date))
      ), chain(id, root_id, n) AS (
        SELECT r.id, r.id, 0 FROM roots r
        UNION ALL
        SELECT e.id, c.root_id, c.n + 1 FROM attendance_events e JOIN chain c ON e.supersedes_event_id = c.id
        WHERE e.type IN ('CORRECTION', 'VOID')
      )
      SELECT e.id, c.root_id, e.type::text AS type, e.source::text AS source, e.occurred_at,
             e.received_at, e.local_date, e.actor_user_id, e.reason, e.supersedes_event_id,
             e.corrected_occurred_at, e.void_scope::text AS void_scope,
             CASE WHEN c.n = 0 THEN r.head_id END AS head_id,
             CASE WHEN c.n = 0 THEN r.voided END AS voided,
             CASE WHEN c.n = 0 THEN r.effective_at END AS effective_at,
             r.root_at, c.n
      FROM chain c JOIN attendance_events e ON e.id = c.id JOIN roots r ON r.id = c.root_id
      ORDER BY r.root_at, c.root_id, c.n`;
  }
}
