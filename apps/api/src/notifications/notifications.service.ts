import { Injectable } from '@nestjs/common';
import {
  NOTIFICATION_READ_RETENTION_DAYS,
  type Notification,
  type NotificationKind,
  type NotificationListQuery,
  type NotificationListResponse,
  type ReadAllNotificationsResponse,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { localTimeOf } from '../scheduling/coverage-intervals.js';
import { coverageFor, minorOkSql, nonSelf } from '../workforce/scope-coverage.js';
import { linkedPersonId, NOT_LINKED } from './self-link.js';

type Tx = Prisma.TransactionClient;

interface Row {
  id: string;
  kind: NotificationKind;
  subject_type: 'OCCURRENCE' | 'COVERAGE';
  subject_id: string;
  occurrence_id: string;
  local_date: Date;
  created_at: Date;
  read_at: Date | null;
}

const NOT_FOUND = 'No notification with this ID.';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Batch 3.5: `/me/notifications` (S21, S38, R5; S26; API-CONTRACTS §6).
 *
 * Every call resolves the account's CURRENT link in its transaction (shared access lock, the
 * Phase 2 `/me` pattern) and touches only that Person's notifications: another Person's id is
 * the same `404` as a missing one. The content is built now, from ids, with current
 * authorization (P35-6): program, times, label and names only while the caller holds
 * `schedules.read` covering their own Person; other people's names only while that coverage is
 * still published `CONFIRMED`, and never an age-protected name the caller may not see (P35-7).
 * Read notifications created more than 180 days ago are hidden from the list, never deleted.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly clock: Clock,
  ) {}

  list(auth: AuthContext, q: NotificationListQuery): Promise<NotificationListResponse> {
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;
    return this.own(auth, async (tx, personId, details) => {
      const unread = q.unread === 'true';
      // S26: read notifications created more than 180 days ago are hidden (never deleted).
      const cutoff = new Date(
        this.clock.now().getTime() - NOTIFICATION_READ_RETENTION_DAYS * 86_400_000,
      );
      const rows = await tx.$queryRaw<Row[]>`
        SELECT id, kind::text AS kind, subject_type::text AS subject_type, subject_id,
               occurrence_id, local_date, created_at, read_at
        FROM notifications
        WHERE recipient_person_id = ${personId}::uuid
          ${unread ? Prisma.sql`AND read_at IS NULL` : Prisma.empty}
          AND NOT (read_at IS NOT NULL AND created_at < ${cutoff}::timestamptz)
          ${cursor ? Prisma.sql`AND (created_at, id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
        ORDER BY created_at DESC, id DESC
        LIMIT ${q.limit + 1}`;
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        items: await details(page),
        nextCursor:
          rows.length > q.limit && last
            ? Buffer.from(
                JSON.stringify({ t: last.created_at.toISOString(), id: last.id }),
              ).toString('base64url')
            : null,
        unreadCount: await unreadCount(tx, personId),
      };
    });
  }

  read(auth: AuthContext, id: string): Promise<Notification> {
    return this.own(auth, async (tx, personId, details) => {
      // Idempotent: the first read time is kept (the database refuses to change it).
      const rows = await tx.$queryRaw<Row[]>`
        UPDATE notifications SET read_at = coalesce(read_at, now())
        WHERE id = ${id}::uuid AND recipient_person_id = ${personId}::uuid
        RETURNING id, kind::text AS kind, subject_type::text AS subject_type, subject_id,
                  occurrence_id, local_date, created_at, read_at`;
      if (rows.length === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
      const [view] = await details(rows);
      return view as Notification;
    });
  }

  readAll(auth: AuthContext): Promise<ReadAllNotificationsResponse> {
    return this.own(auth, async (tx, personId) => {
      const marked = await tx.$executeRaw`
        UPDATE notifications SET read_at = now()
        WHERE recipient_person_id = ${personId}::uuid AND read_at IS NULL`;
      return { marked, unreadCount: await unreadCount(tx, personId) };
    });
  }

  private own<T>(
    auth: AuthContext,
    work: (
      tx: Tx,
      personId: string,
      details: (rows: readonly Row[]) => Promise<Notification[]>,
    ) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const personId = await linkedPersonId(tx, auth.user.id);
        if (personId === null) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
        const self: AuthContext = { ...auth, user: { ...auth.user, personId } };
        const allowed = await this.authz.grantsCover(
          grants,
          self,
          'schedules.read',
          { type: 'person', personId },
          tx,
        );
        return work(tx, personId, (rows) => this.details(tx, auth.user.id, grants, allowed, rows));
      },
      { lock: 'shared' },
    );
  }

  /** P35-6/P35-7: the content, built now from the subjects' current published state. */
  private async details(
    tx: Tx,
    userId: string,
    grants: readonly EffectiveGrant[],
    allowed: boolean,
    rows: readonly Row[],
  ): Promise<Notification[]> {
    const base = (r: Row): Notification => ({
      id: r.id,
      kind: r.kind,
      createdAt: r.created_at.toISOString(),
      readAt: r.read_at?.toISOString() ?? null,
      details: null,
      detailsWithheld: true,
      link: null,
    });
    if (!allowed || rows.length === 0) return rows.map(base);
    const tz = await timeZone(tx);
    const today = localDate(this.clock.now(), tz);
    const dutyIds = [...new Set(rows.map((r) => r.occurrence_id))];
    const duties = await tx.$queryRaw<
      { id: string; program_name: string; label: string | null; s: Date | null; e: Date | null }[]
    >`
      SELECT o.id, pr.name AS program_name, r.label, o.published_start_at AS s,
             o.published_end_at AS e
      FROM shift_occurrences o
      JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
      JOIN programs pr ON pr.id = r.program_id
      WHERE o.id = ANY(${dutyIds}::uuid[])`;
    const dutyOf = new Map(duties.map((d) => [d.id, d]));
    const coverageIds = rows.filter((r) => r.subject_type === 'COVERAGE').map((r) => r.subject_id);
    const coverage = await tx.$queryRaw<
      { id: string; s: Date; e: Date; confirmed: boolean; holder_person_id: string }[]
    >`
      SELECT id, start_at AS s, end_at AS e, published_status = 'CONFIRMED' AS confirmed,
             holder_person_id
      FROM coverage_assignments WHERE id = ANY(${coverageIds}::uuid[])`;
    const coverageOf = new Map(coverage.map((c) => [c.id, c]));
    const coveredDuties = rows.filter((r) => r.kind === 'DUTY_COVERED').map((r) => r.occurrence_id);
    const substitutes = await tx.$queryRaw<{ occurrence_id: string; person_id: string }[]>`
      SELECT occurrence_id, substitute_person_id AS person_id FROM coverage_assignments
      WHERE occurrence_id = ANY(${coveredDuties}::uuid[]) AND published_status = 'CONFIRMED'
      ORDER BY start_at, id`;
    const people = [
      ...new Set([
        ...substitutes.map((x) => x.person_id),
        ...coverage.filter((c) => c.confirmed).map((c) => c.holder_person_id),
      ]),
    ];
    const names = new Map<string, string | null>();
    if (people.length > 0) {
      const minors = (
        await coverageFor(tx, userId, nonSelf(grants), ['workforce.read_minors'] as const)
      )['workforce.read_minors'];
      for (const p of await tx.$queryRaw<{ id: string; name: string; ok: boolean }[]>`
        SELECT p.id,
               person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS name,
               ${minorOkSql(minors, Prisma.raw('p.id'), today)} AS ok
        FROM persons p WHERE p.id = ANY(${people}::uuid[])`) {
        names.set(p.id, p.ok ? p.name : null);
      }
    }
    return rows.map((r) => {
      const d = dutyOf.get(r.occurrence_id);
      const c = r.subject_type === 'COVERAGE' ? coverageOf.get(r.subject_id) : undefined;
      const s = c?.s ?? d?.s ?? null;
      const e = c?.e ?? d?.e ?? null;
      if (!d || !s || !e) return base(r);
      const localDay = fromDbDate(r.local_date);
      let named: (string | null)[] = [];
      if (r.kind === 'COVERAGE_ASSIGNED' && c?.confirmed) {
        named = [names.get(c.holder_person_id) ?? null];
      } else if (r.kind === 'DUTY_COVERED') {
        named = substitutes
          .filter((x) => x.occurrence_id === r.occurrence_id)
          .map((x) => names.get(x.person_id) ?? null);
      }
      return {
        ...base(r),
        detailsWithheld: false,
        details: {
          localDate: localDay,
          localStartTime: localTimeOf(s, tz),
          localEndTime: localTimeOf(e, tz),
          programName: d.program_name,
          label: d.label,
          people: named,
        },
        link: { kind: 'MY_SCHEDULE', from: localDay, to: localDay },
      };
    });
  }
}

async function unreadCount(tx: Tx, personId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM notifications
    WHERE recipient_person_id = ${personId}::uuid AND read_at IS NULL`;
  return Number(rows[0]?.n ?? 0);
}

async function timeZone(reader: Tx): Promise<string> {
  const rows = await reader.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return rows[0]?.tz ?? 'America/Toronto';
}

/** Only the exact cursor this API emits (an ISO round trip, a strict UUID); otherwise `400`. */
function decodeCursor(cursor: string): { t: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      id?: unknown;
    };
    if (
      typeof v.t === 'string' &&
      ISO.test(v.t) &&
      v.t >= '0001' &&
      !Number.isNaN(Date.parse(v.t)) &&
      new Date(v.t).toISOString() === v.t &&
      typeof v.id === 'string' &&
      UUID.test(v.id)
    ) {
      return { t: v.t, id: v.id };
    }
  } catch {
    // fall through
  }
  throw new AppException('VALIDATION_FAILED', {
    errors: [{ location: 'query', path: 'cursor', code: 'custom', message: 'invalid cursor' }],
  });
}
