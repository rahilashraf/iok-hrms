import { Injectable } from '@nestjs/common';
import {
  type MyInterval,
  type MyScheduleItem,
  type MyScheduleQuery,
  type MyScheduleResponse,
  SCHEDULE_MAX_RANGE_DAYS,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { linkedPersonId, NOT_LINKED } from '../notifications/self-link.js';
import { coverageFor, minorOkSql, nonSelf } from '../workforce/scope-coverage.js';
import { type Interval, localTimeOf } from './coverage-intervals.js';
import { publishedProjection } from './coverage-projection.js';
import { daysBetween } from './wall-time.js';

type Tx = Prisma.TransactionClient;

interface DutyRow {
  id: string;
  revision: number;
  assignment_id: string;
  program_id: string;
  program_name: string;
  position_id: string;
  position_name: string;
  work_location_id: string | null;
  work_location_name: string | null;
  slot_id: string | null;
  label: string | null;
  local_date: Date;
  s: Date;
  e: Date;
}

/**
 * Batch 3.5: `GET /me/schedule` (API-CONTRACTS §6; S20; PERMISSIONS-AND-SCOPES §3–§4).
 *
 * The caller's currently linked Person (read in this transaction under the shared access lock,
 * the Phase 2 `/me` pattern), SELF `schedules.read` covering it, and PUBLISHED state only:
 * live published duties (expected parts per R12.3, "Covered by" for confirmed coverage, released
 * parts without a reason) and the duties they cover ("Covering for"). Another person's name is
 * withheld when they are age-protected and the caller may not see them (P35-7). Never reasons,
 * notes, pay arrangements, drafts, `EXPLORING` requests or unpublished coverage.
 */
@Injectable()
export class MyScheduleService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly clock: Clock,
  ) {}

  schedule(auth: AuthContext, q: MyScheduleQuery): Promise<MyScheduleResponse> {
    if (daysBetween(q.from, q.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        errors: [
          {
            location: 'query',
            path: 'to',
            code: 'custom',
            message: `the range is at most ${SCHEDULE_MAX_RANGE_DAYS} days`,
          },
        ],
      });
    }
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const personId = await linkedPersonId(tx, auth.user.id);
        if (personId === null) throw new AccessRefusal('NOT_FOUND', NOT_LINKED);
        const self: AuthContext = { ...auth, user: { ...auth.user, personId } };
        if (
          !(await this.authz.grantsCover(
            grants,
            self,
            'schedules.read',
            { type: 'person', personId },
            tx,
          ))
        ) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'You do not have permission to perform this action.',
            {
              action: 'access.denied',
              details: { required: ['schedules.read'], where: 'self:schedule' },
            },
          );
        }
        const tz = await timeZone(tx);
        const today = localDate(this.clock.now(), tz);
        return this.build(tx, auth.user.id, grants, personId, q, tz, today);
      },
      { lock: 'shared' },
    );
  }

  private async build(
    tx: Tx,
    userId: string,
    grants: Parameters<typeof nonSelf>[0],
    personId: string,
    q: MyScheduleQuery,
    tz: string,
    today: string,
  ): Promise<MyScheduleResponse> {
    const select = Prisma.sql`
      SELECT o.id, o.published_revision AS revision, r.assignment_id, r.program_id,
             pr.name AS program_name, r.position_id, po.title AS position_name,
             r.work_location_id, wl.name AS work_location_name, r.slot_id, r.label, r.local_date,
             o.published_start_at AS s, o.published_end_at AS e
      FROM shift_occurrences o
      JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
      JOIN programs pr ON pr.id = r.program_id
      JOIN positions po ON po.id = r.position_id
      LEFT JOIN work_locations wl ON wl.id = r.work_location_id`;
    const own = await tx.$queryRaw<DutyRow[]>`
      ${select}
      WHERE o.person_id = ${personId}::uuid AND o.published_live
        AND r.local_date BETWEEN ${q.from}::date AND ${q.to}::date`;
    const covering = await tx.$queryRaw<
      (DutyRow & {
        coverage_id: string;
        substitute_assignment_id: string;
        holder_person_id: string;
      })[]
    >`
      SELECT d.*, c.id AS coverage_id, c.substitute_assignment_id, c.holder_person_id
      FROM (${select}
            WHERE o.published_live AND r.local_date BETWEEN ${q.from}::date AND ${q.to}::date
              AND o.id IN (SELECT occurrence_id FROM coverage_assignments
                           WHERE substitute_person_id = ${personId}::uuid
                             AND published_status = 'CONFIRMED')) d
      JOIN coverage_assignments c ON c.occurrence_id = d.id
      WHERE c.substitute_person_id = ${personId}::uuid AND c.published_status = 'CONFIRMED'`;
    const projections = new Map(
      (await publishedProjection(tx, [...own.map((d) => d.id), ...covering.map((c) => c.id)])).map(
        (p) => [p.occurrenceId, p],
      ),
    );
    // Display names of the other people involved, with age protection for the caller (P35-7).
    const others = [
      ...new Set([
        ...[...projections.values()].flatMap((p) => p.substitutes.map((s) => s.personId)),
        ...covering.map((c) => c.holder_person_id),
      ]),
    ].filter((id) => id !== personId);
    const names = new Map<string, string | null>();
    if (others.length > 0) {
      const minors = (
        await coverageFor(tx, userId, nonSelf(grants), ['workforce.read_minors'] as const)
      )['workforce.read_minors'];
      const rows = await tx.$queryRaw<{ id: string; name: string; ok: boolean }[]>`
        SELECT p.id,
               person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS name,
               ${minorOkSql(minors, Prisma.raw('p.id'), today)} AS ok
        FROM persons p WHERE p.id = ANY(${others}::uuid[])`;
      for (const r of rows) names.set(r.id, r.ok ? r.name : null);
    }
    const colleague = (id: string) => {
      const name = names.get(id) ?? null;
      return { displayName: name, withheld: name === null };
    };
    const iv = (i: Interval): MyInterval => ({
      startAt: new Date(i.start).toISOString(),
      endAt: new Date(i.end).toISOString(),
      localStartTime: localTimeOf(i.start, tz),
      localEndTime: localTimeOf(i.end, tz),
    });
    const common = (d: DutyRow) => ({
      occurrenceId: d.id,
      revision: d.revision,
      programId: d.program_id,
      programName: d.program_name,
      positionId: d.position_id,
      positionName: d.position_name,
      workLocationId: d.work_location_id,
      workLocationName: d.work_location_name,
      slotId: d.slot_id,
      label: d.label,
      localDate: fromDbDate(d.local_date),
    });
    const items: MyScheduleItem[] = [];
    for (const d of own) {
      const p = projections.get(d.id);
      if (!p) continue;
      items.push({
        ...common(d),
        role: 'ORIGINAL',
        coverageId: null,
        assignmentId: d.assignment_id,
        interval: iv({ start: d.s.getTime(), end: d.e.getTime() }),
        expected: p.holder.map(iv),
        coveredBy: p.substitutes.map((s) => ({
          interval: iv(s.interval),
          by: colleague(s.personId),
        })),
        released: p.uncovered.map(iv),
        coveringFor: null,
      });
    }
    for (const c of covering) {
      const s = projections.get(c.id)?.substitutes.find((x) => x.coverageId === c.coverage_id);
      if (!s) continue;
      items.push({
        ...common(c),
        role: 'COVERAGE',
        coverageId: c.coverage_id,
        assignmentId: c.substitute_assignment_id,
        interval: iv(s.interval),
        expected: [],
        coveredBy: [],
        released: [],
        coveringFor: colleague(c.holder_person_id),
      });
    }
    items.sort(
      (a, b) =>
        a.interval.startAt.localeCompare(b.interval.startAt) ||
        a.occurrenceId.localeCompare(b.occurrenceId),
    );
    return { from: q.from, to: q.to, timeZone: tz, items };
  }
}

async function timeZone(reader: Tx): Promise<string> {
  const rows = await reader.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return rows[0]?.tz ?? 'America/Toronto';
}
