import { Injectable } from '@nestjs/common';
import {
  EXPECTED_SEGMENT_MAX_DAYS,
  type ExpectedSegmentsQuery,
  type ExpectedSegmentsResponse,
} from '@iok/contracts';
import { AuthorizationService } from '../access/authorization.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { localDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type DerivedSegment, forPerson, publicSegment } from './expected-work.js';
import { scheduleAccess, scheduleVisibleSql, scheduleWorkingSql } from './scheduling-access.js';
import { daysBetween } from './wall-time.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * Batch 3.5: `ExpectedWorkSegment` (ARCHITECTURE §14.1, R12.3; API-CONTRACTS §7).
 *
 * - **Phase 4** calls `forPerson` directly (no HTTP, no access filter: Phase 4 applies its own).
 * - **`GET /schedules/expected-segments`** (P35-14): `schedules.read` covering the Person. Each
 *   segment is returned only when the caller's read predicate (3.1A visibility, age protection,
 *   frozen-program rule) reaches its assignment, so a program manager sees only their
 *   program's segments of a Person, and `UNCOVERED` gaps only of that Person's own duties.
 *   `coverSought` (working-state `EXPLORING`, P34B-18) is computed only for duties the caller
 *   has working access to. A Person with no visible assignment is `404`.
 */
@Injectable()
export class ExpectedWorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly clock: Clock,
  ) {}

  /** The internal Phase 4 contract: every segment of the Person, published state only. */
  forPerson(reader: Reader, personId: string, from: string, to: string): Promise<DerivedSegment[]> {
    return forPerson(reader, personId, from, to);
  }

  async segments(auth: AuthContext, q: ExpectedSegmentsQuery): Promise<ExpectedSegmentsResponse> {
    if (daysBetween(q.from, q.to) + 1 > EXPECTED_SEGMENT_MAX_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        errors: [
          {
            location: 'query',
            path: 'to',
            code: 'custom',
            message: `the range is at most ${EXPECTED_SEGMENT_MAX_DAYS} days`,
          },
        ],
      });
    }
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const tz = await this.timeZone();
    const today = localDate(this.clock.now(), tz);
    const seen = await this.prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM assignments a
        WHERE a.person_id = ${q.personId}::uuid AND ${scheduleVisibleSql(acc, 'a', today)}
      ) AS ok`;
    const all = await forPerson(this.prisma, q.personId, q.from, q.to);
    // One query decides visibility (and working access, for coverSought) per assignment and
    // record program, with the same predicates as every other schedule read.
    // Security review M1: the other side of each authorized overlap goes through the same check,
    // and an authorization id is kept only when that side is visible too (3.3 both-sides rule).
    const keys = [
      ...new Set(
        all.flatMap((s) => [
          `${s.accessAssignmentId}|${s.programId}`,
          ...s.overlapSides.map((o) => `${o.assignmentId}|${o.programId}`),
        ]),
      ),
    ];
    const access = new Map<string, { visible: boolean; working: boolean }>();
    if (keys.length > 0) {
      const rows = await this.prisma.$queryRaw<
        { assignment_id: string; program_id: string; visible: boolean; working: boolean }[]
      >`
        SELECT x.aid AS assignment_id, x.pid AS program_id,
               ${scheduleVisibleSql(acc, 'a', today, 'x.pid')} AS visible,
               ${scheduleWorkingSql(acc, 'a', today, 'x.pid')} AS working
        FROM unnest(${keys.map((k) => k.split('|')[0])}::uuid[],
                    ${keys.map((k) => k.split('|')[1])}::uuid[]) AS x(aid, pid)
        JOIN assignments a ON a.id = x.aid`;
      for (const r of rows) {
        access.set(`${r.assignment_id}|${r.program_id}`, {
          visible: r.visible,
          working: r.working,
        });
      }
    }
    const shown = all.filter((s) => access.get(`${s.accessAssignmentId}|${s.programId}`)?.visible);
    if (shown.length === 0 && seen[0]?.ok !== true) {
      throw new AppException('NOT_FOUND', { detail: 'No person with this ID.' });
    }
    let disclosed = true;
    const items = shown.map((s) => {
      const working = access.get(`${s.accessAssignmentId}|${s.programId}`)?.working === true;
      if (s.role === 'ORIGINAL' && !working) disclosed = false;
      const overlapAuthorizationIds = [
        ...new Set(
          s.overlapSides
            .filter((o) => access.get(`${o.assignmentId}|${o.programId}`)?.visible === true)
            .map((o) => o.authorizationId),
        ),
      ].sort();
      return publicSegment({
        ...s,
        coverSought: working ? s.coverSought : false,
        overlapAuthorizationIds,
      });
    });
    return {
      personId: q.personId,
      from: q.from,
      to: q.to,
      coverSoughtDisclosed: disclosed,
      items,
    };
  }

  private async timeZone(): Promise<string> {
    const rows = await this.prisma.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }
}
