import { createHmac, hkdfSync } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CreateOverlapAuthorizationRequest,
  type Overlap,
  type OverlapAuthorization,
  type OverlapAuthorizationListQuery,
  type OverlapAuthorizationListResponse,
  overlapAuthorizationSchema,
  type OverlapListQuery,
  type OverlapListResponse,
  type OverlapSide,
  type RevokeOverlapAuthorizationRequest,
  type RevokeOverlapAuthorizationResponse,
  SCHEDULE_MAX_RANGE_DAYS,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Coverage, coverageFor, nonSelf } from '../workforce/scope-coverage.js';
import {
  differentLocations,
  type OverlapRow,
  overlapPairs,
  type OverlapState,
} from './overlap-detection.js';
import {
  type ScheduleAccess,
  scheduleAccess,
  scheduleVisibleSql,
  scheduleWorkingSql,
} from './scheduling-access.js';
import { BusyTally, recordBusyDisclosure } from './busy-disclosure.js';
import { databaseCause } from './scheduling.service.js';
import { slotNeedsOrganizationSql } from './slot-management.js';
import { daysBetween } from './wall-time.js';
import { uuid7 } from './uuid7.js';
import { requestPersonRederivation } from '../attendance/schedule-evidence.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const NOT_FOUND_AUTHORIZATION = 'No overlap authorization with this ID.';
const NOT_FOUND_ASSIGNMENTS = 'No such assignments of this person.';

interface OccurrenceRow {
  occurrence_id: string;
  approved_start_at: Date;
  approved_end_at: Date;
}

interface AuthorizationRow {
  id: string;
  person_id: string;
  assignment_a_id: string;
  assignment_b_id: string;
  program_a_id: string;
  program_b_id: string;
  kind: 'STANDING' | 'TEMPORARY' | 'ONE_TIME';
  valid_from: Date | null;
  valid_to: Date | null;
  compatibility_statement: string;
  reason: string;
  approver_scope: 'ORGANIZATION' | 'PROGRAM';
  approved_by_id: string;
  approved_at: Date;
  status: 'ACTIVE' | 'REVOKED';
  revoked_by_id: string | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  version: number;
}

/**
 * Overlaps and overlap authorizations (Phase 3, Batch 3.3; S9, S10, S29; ARCHITECTURE §4.5, §7;
 * API-CONTRACTS §5; owner decisions O1–O4).
 *
 * **Visibility (S29, O3).** Each side of an overlap is shown in full only when the caller may
 * see that duty (`schedules.read` over its assignment with its frozen program and age
 * protection; for the working view, schedule management). When only one side is visible, the
 * other is `BUSY` — nothing but the fact — and only to a caller who manages the visible side
 * ("when scheduling that Person"). The overlap's times are the overlapping portion only.
 * Authorization ids and location comparisons need both sides visible. Nothing is returned when
 * neither side is visible.
 *
 * **Approval (S10, R6).** `schedules.approve_overlap` covering BOTH assignments' programs; both
 * assignments visible to the approver; never the Person themselves (the subject and the holder
 * of both assignments are the same Person; also enforced by a trigger). Organization-managed
 * slot duties need an organization-scope approver. Approve and revoke lock the Person row
 * `FOR UPDATE`, so they serialize with publication and every schedule write for that Person.
 */
@Injectable()
export class OverlapService {
  /** Keys the opaque tiebreak of hidden sides in list cursors (review L1). */
  private readonly cursorKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    const secret = config.mfa.encryptionKeys[0];
    if (!secret) throw new Error('A server secret is required for overlap list cursors');
    this.cursorKey = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms overlap cursor v1', 32),
    );
  }

  /** A side's sort key: its id when visible; an opaque keyed digest of the id when hidden. */
  private sideKey(o: Overlap, side: 'a' | 'b', r: OverlapRow): string {
    const s = o[side];
    if (s.visibility === 'FULL') return s.occurrenceId;
    const id = side === 'a' ? r.x_id : r.y_id;
    return `~${createHmac('sha256', this.cursorKey).update(id).digest('base64url').slice(0, 22)}`;
  }

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  /** The instants of local midnight at `from` and the day after `to`, in the organization zone. */
  private async window(reader: Reader, from: string, to: string) {
    const tz = await this.timeZone(reader);
    const rows = await reader.$queryRaw<{ f: Date; t: Date }[]>`
      SELECT (${from}::date::timestamp AT TIME ZONE ${tz}) AS f,
             ((${to}::date + 1)::timestamp AT TIME ZONE ${tz}) AS t`;
    return { from: rows[0]?.f as Date, to: rows[0]?.t as Date };
  }

  private static approveCoverage(
    reader: Reader,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
  ): Promise<Coverage> {
    return coverageFor(reader, auth.user.id, nonSelf(grants), ['schedules.approve_overlap']).then(
      (c) => c['schedules.approve_overlap'],
    );
  }

  /** `schedules.approve_overlap` covering both programs (organization-wide included). */
  static approvesBoth(approve: Coverage, a: string, b: string): boolean {
    return approve.org || (approve.programs.includes(a) && approve.programs.includes(b));
  }

  /** Which of `ids` the caller may see in `view` (O3), and which they manage. */
  private static async sideAccess(
    reader: Reader,
    acc: ScheduleAccess,
    today: string,
    ids: string[],
  ): Promise<Map<string, { visible: boolean; working: boolean }>> {
    if (ids.length === 0) return new Map();
    const rows = await reader.$queryRaw<{ id: string; visible: boolean; working: boolean }[]>`
      SELECT o.id, ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} AS visible,
             ${scheduleWorkingSql(acc, 'a', today, 'o.program_id')} AS working
      FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
      WHERE o.id = ANY(${ids}::uuid[])`;
    return new Map(rows.map((r) => [r.id, { visible: r.visible, working: r.working }]));
  }

  /**
   * Projects overlap rows for the caller (O3, S29): full sides they may see; `BUSY` for the
   * other side only when they manage the visible side; nothing when neither is visible.
   */
  static project(
    rows: OverlapRow[],
    view: 'WORKING' | 'PUBLISHED',
    access: Map<string, { visible: boolean; working: boolean }>,
  ): Overlap[] {
    const out: Overlap[] = [];
    const seen = (id: string) => {
      const a = access.get(id);
      return view === 'WORKING' ? a?.working === true : a?.visible === true;
    };
    for (const r of rows) {
      const xs = seen(r.x_id);
      const ys = seen(r.y_id);
      if (!xs && !ys) continue;
      if (xs !== ys && access.get(xs ? r.x_id : r.y_id)?.working !== true) continue;
      const side = (show: boolean, which: 'x' | 'y'): OverlapSide =>
        !show
          ? { visibility: 'BUSY' }
          : {
              visibility: 'FULL',
              occurrenceId: which === 'x' ? r.x_id : r.y_id,
              assignmentId: which === 'x' ? r.x_assignment : r.y_assignment,
              programId: which === 'x' ? r.x_program : r.y_program,
              localDate: fromDbDate(which === 'x' ? r.x_date : r.y_date),
              startAt: (which === 'x' ? r.x_start : r.y_start).toISOString(),
              endAt: (which === 'x' ? r.x_end : r.y_end).toISOString(),
              label: which === 'x' ? r.x_label : r.y_label,
              workLocationId: which === 'x' ? r.x_location : r.y_location,
            };
      out.push({
        personId: r.person_id,
        view,
        status: r.authorization_id ? 'AUTHORIZED' : 'UNAUTHORIZED',
        overlapStartAt: r.overlap_start.toISOString(),
        overlapEndAt: r.overlap_end.toISOString(),
        a: side(xs, 'x'),
        b: side(ys, 'y'),
        differentLocations: xs && ys ? differentLocations(r) : null,
        authorizationId: xs && ys ? r.authorization_id : null,
      });
    }
    return out;
  }

  /** D-5: the BUSY sides of projected overlaps, per Person. */
  static busyTally(overlaps: readonly Overlap[]): BusyTally {
    const tally = new BusyTally();
    for (const o of overlaps) {
      tally.add(o.personId, [o.a, o.b].filter((side) => side.visibility === 'BUSY').length);
    }
    return tally;
  }

  // -------------------------------------------------------------------------
  // GET /schedules/overlaps
  // -------------------------------------------------------------------------

  async list(auth: AuthContext, q: OverlapListQuery): Promise<OverlapListResponse> {
    if (daysBetween(q.from, q.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'The request query is invalid.',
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
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const now = this.clock.now();
    const today = localDate(now, await this.timeZone(this.prisma));
    const win = await this.window(this.prisma, q.from, q.to);
    // Persons with a duty the caller may see in the window (and the filters).
    const side =
      q.view === 'WORKING'
        ? scheduleWorkingSql(acc, 'a', today, 'o.program_id')
        : scheduleVisibleSql(acc, 'a', today, 'o.program_id');
    const persons = await this.prisma.$queryRaw<{ person_id: string }[]>`
      SELECT DISTINCT o.person_id FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
      WHERE o.local_date BETWEEN (${q.from}::date - 1) AND (${q.to}::date + 1)
        AND (${q.personId ?? null}::uuid IS NULL OR o.person_id = ${q.personId ?? null}::uuid)
        AND (${q.programId ?? null}::uuid IS NULL OR o.program_id = ${q.programId ?? null}::uuid)
        AND ${side}`;
    if (persons.length === 0) return { items: [], nextCursor: null };
    const state: OverlapState = q.view === 'WORKING' ? { kind: 'WORKING' } : { kind: 'PUBLISHED' };
    const rows = await overlapPairs(this.prisma, state, {
      personIds: persons.map((p) => p.person_id),
      from: win.from,
      to: win.to,
    });
    const access = await OverlapService.sideAccess(this.prisma, acc, today, [
      ...new Set(rows.flatMap((r) => [r.x_id, r.y_id])),
    ]);
    // Review L1: a unique, total order (overlap start and end, then both sides; a hidden side
    // by a keyed digest that reveals nothing), so cursor pages never skip or repeat.
    let keyed = rows
      .flatMap((r) =>
        OverlapService.project([r], q.view, access).map((o) => ({
          o,
          key: `${o.overlapStartAt}|${o.overlapEndAt}|${this.sideKey(o, 'a', r)}|${this.sideKey(o, 'b', r)}`,
        })),
      )
      .filter(
        ({ o }) =>
          (q.status === undefined || o.status === q.status) &&
          (q.programId === undefined ||
            [o.a, o.b].some(
              (side) => side.visibility === 'FULL' && side.programId === q.programId,
            )),
      )
      .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    if (q.cursor) {
      const after = Buffer.from(q.cursor, 'base64url').toString('utf8');
      keyed = keyed.filter((k) => k.key > after);
    }
    const page = keyed.slice(0, q.limit);
    const last = page.at(-1);
    // D-5 (P33-14): one read-audit event when this page discloses BUSY sides; written before
    // the response is released (fail closed).
    await recordBusyDisclosure(
      this.audit,
      auth,
      'overlaps',
      OverlapService.busyTally(page.map((k) => k.o)),
      { overlapView: q.view },
    );
    return {
      items: page.map((k) => k.o),
      nextCursor:
        keyed.length > q.limit && last ? Buffer.from(last.key).toString('base64url') : null,
    };
  }

  // -------------------------------------------------------------------------
  // GET /schedules/overlap-authorizations
  // -------------------------------------------------------------------------

  private static state(a: AuthorizationRow, today: string): 'ACTIVE' | 'EXPIRED' | 'REVOKED' {
    if (a.status === 'REVOKED') return 'REVOKED';
    if (a.kind === 'TEMPORARY' && a.valid_to && fromDbDate(a.valid_to) < today) return 'EXPIRED';
    return 'ACTIVE';
  }

  private async occurrencesOf(
    reader: Reader,
    ids: string[],
  ): Promise<Map<string, OccurrenceRow[]>> {
    const out = new Map<string, OccurrenceRow[]>();
    if (ids.length === 0) return out;
    const rows = await reader.$queryRaw<(OccurrenceRow & { authorization_id: string })[]>`
      SELECT authorization_id, occurrence_id, approved_start_at, approved_end_at
      FROM overlap_authorization_occurrences
      WHERE authorization_id = ANY(${ids}::uuid[])
      ORDER BY authorization_id, approved_start_at, occurrence_id`;
    for (const r of rows) out.set(r.authorization_id, [...(out.get(r.authorization_id) ?? []), r]);
    return out;
  }

  /** Batch 3.4B (Q3): the coverage named by ONE_TIME authorizations. */
  private async coverageOf(
    reader: Reader,
    ids: string[],
  ): Promise<
    Map<string, { coverage_id: string; approved_start_at: Date; approved_end_at: Date }[]>
  > {
    const out = new Map<
      string,
      { coverage_id: string; approved_start_at: Date; approved_end_at: Date }[]
    >();
    if (ids.length === 0) return out;
    const rows = await reader.$queryRaw<
      {
        authorization_id: string;
        coverage_id: string;
        approved_start_at: Date;
        approved_end_at: Date;
      }[]
    >`
      SELECT authorization_id, coverage_id, approved_start_at, approved_end_at
      FROM overlap_authorization_coverages
      WHERE authorization_id = ANY(${ids}::uuid[])
      ORDER BY authorization_id, approved_start_at, coverage_id`;
    for (const r of rows) out.set(r.authorization_id, [...(out.get(r.authorization_id) ?? []), r]);
    return out;
  }

  private async toAuthorization(
    reader: Reader,
    a: AuthorizationRow,
    today: string,
  ): Promise<OverlapAuthorization> {
    return this.toAuthorizationWith(
      a,
      today,
      (await this.occurrencesOf(reader, [a.id])).get(a.id) ?? [],
      true,
      (await this.coverageOf(reader, [a.id])).get(a.id) ?? [],
    );
  }

  private toAuthorizationWith(
    a: AuthorizationRow,
    today: string,
    occ: OccurrenceRow[],
    full = true,
    cov: { coverage_id: string; approved_start_at: Date; approved_end_at: Date }[] = [],
  ): OverlapAuthorization {
    return overlapAuthorizationSchema.parse({
      id: a.id,
      personId: a.person_id,
      assignmentAId: a.assignment_a_id,
      assignmentBId: a.assignment_b_id,
      programAId: a.program_a_id,
      programBId: a.program_b_id,
      kind: a.kind,
      validFrom: a.valid_from ? fromDbDate(a.valid_from) : null,
      validTo: a.valid_to ? fromDbDate(a.valid_to) : null,
      approvalDetails: full ? 'FULL' : 'WITHHELD',
      compatibilityStatement: full ? a.compatibility_statement : null,
      reason: full ? a.reason : null,
      approverScope: a.approver_scope,
      approvedById: full ? a.approved_by_id : null,
      approvedAt: a.approved_at.toISOString(),
      state: OverlapService.state(a, today),
      revokedById: full ? a.revoked_by_id : null,
      revokedAt: a.revoked_at ? a.revoked_at.toISOString() : null,
      revokeReason: full ? a.revoke_reason : null,
      occurrences: occ.map((o) => ({
        occurrenceId: o.occurrence_id,
        approvedStartAt: o.approved_start_at.toISOString(),
        approvedEndAt: o.approved_end_at.toISOString(),
      })),
      coverage: cov.map((c) => ({
        coverageId: c.coverage_id,
        approvedStartAt: c.approved_start_at.toISOString(),
        approvedEndAt: c.approved_end_at.toISOString(),
      })),
      version: a.version,
    });
  }

  async listAuthorizations(
    auth: AuthContext,
    q: OverlapAuthorizationListQuery,
  ): Promise<OverlapAuthorizationListResponse> {
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const today = localDate(this.clock.now(), await this.timeZone(this.prisma));
    let after: { at: string; id: string } | null = null;
    if (q.cursor) {
      // Review L4: a malformed cursor is a client error, never a database cast failure.
      const [at, id, extra] = Buffer.from(q.cursor, 'base64url').toString('utf8').split('|');
      if (
        extra !== undefined ||
        !at ||
        !id ||
        Number.isNaN(Date.parse(at)) ||
        !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(at) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
      ) {
        throw new AppException('VALIDATION_FAILED', {
          detail: 'The request query is invalid.',
          errors: [
            { location: 'query', path: 'cursor', code: 'custom', message: 'invalid cursor' },
          ],
        });
      }
      after = { at, id };
    }
    // Both assignments must be visible (schedules.read with age protection) WITH the programs
    // recorded on the authorization (review L2: a program never inherits another program's
    // history after a transfer): an authorization reveals both assignments of one Person.
    const rows = await this.prisma.$queryRaw<AuthorizationRow[]>`
      SELECT x.id, x.person_id, x.assignment_a_id, x.assignment_b_id, x.program_a_id,
             x.program_b_id, x.kind::text AS kind, x.valid_from, x.valid_to,
             x.compatibility_statement, x.reason, x.approver_scope, x.approved_by_id,
             x.approved_at, x.status::text AS status, x.revoked_by_id, x.revoked_at,
             x.revoke_reason, x.version
      FROM overlap_authorizations x
      JOIN assignments a ON a.id = x.assignment_a_id
      JOIN assignments b ON b.id = x.assignment_b_id
      WHERE ${scheduleVisibleSql(acc, 'a', today, 'x.program_a_id')}
        AND ${scheduleVisibleSql(acc, 'b', today, 'x.program_b_id')}
        AND (${q.personId ?? null}::uuid IS NULL OR x.person_id = ${q.personId ?? null}::uuid)
        AND (${q.assignmentId ?? null}::uuid IS NULL
             OR ${q.assignmentId ?? null}::uuid IN (x.assignment_a_id, x.assignment_b_id))
        AND (${q.state ?? null}::text IS NULL
             OR (${q.state ?? null} = 'REVOKED' AND x.status = 'REVOKED')
             OR (${q.state ?? null} = 'EXPIRED' AND x.status = 'ACTIVE' AND x.kind = 'TEMPORARY'
                 AND x.valid_to < ${today}::date)
             OR (${q.state ?? null} = 'ACTIVE' AND x.status = 'ACTIVE'
                 AND NOT (x.kind = 'TEMPORARY' AND x.valid_to < ${today}::date)))
        AND (${after?.at ?? null}::timestamptz IS NULL
             OR (x.approved_at, x.id) < (${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid))
      ORDER BY x.approved_at DESC, x.id DESC
      LIMIT ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    // Review L5: the named duties of the whole page in one query.
    const occ = await this.occurrencesOf(
      this.prisma,
      page.map((r) => r.id),
    );
    const cov = await this.coverageOf(
      this.prisma,
      page.map((r) => r.id),
    );
    // Owner acceptance review: approval metadata only for approvers of both recorded programs.
    const approve = await OverlapService.approveCoverage(this.prisma, auth, grants);
    const items = page.map((r) =>
      this.toAuthorizationWith(
        r,
        today,
        occ.get(r.id) ?? [],
        OverlapService.approvesBoth(approve, r.program_a_id, r.program_b_id),
        cov.get(r.id) ?? [],
      ),
    );
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(`${last.approved_at.toISOString()}|${last.id}`).toString('base64url')
          : null,
    };
  }

  // -------------------------------------------------------------------------
  // POST /schedules/overlap-authorizations
  // -------------------------------------------------------------------------

  /** The approver's authority over the pair (S10, R6); throws the audited refusals. */
  private async assertApprover(
    tx: Tx,
    auth: AuthContext,
    approve: Coverage,
    personId: string,
    programs: [string, string],
    subject: { type: string; id: string },
  ): Promise<void> {
    const self = await tx.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    if (self[0]?.person_id === personId) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot authorize or revoke an overlap of your own duties. Ask another approver.',
        {
          action: 'access.escalation_blocked',
          subject,
          details: { reason: 'self_overlap_approval', required: ['schedules.approve_overlap'] },
        },
      );
    }
    if (!OverlapService.approvesBoth(approve, programs[0], programs[1])) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'Approving this overlap needs authority over both programs.',
        {
          action: 'access.denied',
          subject,
          details: { required: ['schedules.approve_overlap'], where: 'overlap:both_programs' },
        },
      );
    }
  }

  async create(
    auth: AuthContext,
    input: CreateOverlapAuthorizationRequest,
    key: string | null,
  ): Promise<IdempotentResult<OverlapAuthorization>> {
    return this.mapErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const approve = await OverlapService.approveCoverage(tx, auth, grants);
          if (!approve.org && approve.programs.length === 0) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'You do not have permission to perform this action.',
              {
                action: 'access.denied',
                details: { required: ['schedules.approve_overlap'], where: 'transaction' },
              },
            );
          }
          const acc = await scheduleAccess(tx, auth, grants);
          const now = this.clock.now();
          const today = localDate(now, await this.timeZone(tx));
          // Lock order: the Person, then the assignments, then the named duties.
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${input.personId}::uuid FOR UPDATE`;
          // Batch 4.5B-1 (Q5): the approval takes effect at an application-clock instant read
          // AFTER the Person lock, the clock attendance evidence is captured with under the same
          // lock (never the earlier transaction start, which would be marginally retroactive).
          const effectiveAt = this.clock.now();
          const [lo, hi] = [input.assignmentAId, input.assignmentBId].sort() as [string, string];
          const rows = await tx.$queryRaw<
            {
              id: string;
              person_id: string;
              program_id: string;
              status: string;
              end_date: Date | null;
              visible: boolean;
            }[]
          >`
            SELECT a.id, a.person_id, a.program_id, a.status::text AS status, a.end_date,
                   ${scheduleVisibleSql(acc, 'a', today)} AS visible
            FROM assignments a WHERE a.id IN (${lo}::uuid, ${hi}::uuid)
            ORDER BY a.id FOR SHARE`;
          const a = rows.find((r) => r.id === lo);
          const b = rows.find((r) => r.id === hi);
          if (
            !a ||
            !b ||
            a.person_id !== input.personId ||
            b.person_id !== input.personId ||
            !a.visible ||
            !b.visible
          ) {
            throw new AccessRefusal('NOT_FOUND', NOT_FOUND_ASSIGNMENTS);
          }
          await this.assertApprover(
            tx,
            auth,
            approve,
            input.personId,
            [a.program_id, b.program_id],
            {
              type: 'person',
              id: input.personId,
            },
          );
          return this.idempotency.run(
            tx,
            {
              actorUserId: auth.user.id,
              key,
              scope: 'POST /schedules/overlap-authorizations',
              body: input,
            },
            // Bodies stored before P33-15 had no marker; only the approver's own create is replayed.
            (stored) =>
              overlapAuthorizationSchema.parse({
                approvalDetails: 'FULL',
                ...(stored as Record<string, unknown>),
              }),
            async () => {
              for (const r of [a, b]) {
                if (r.status !== 'ACTIVE' || (r.end_date && fromDbDate(r.end_date) < today)) {
                  throw new AccessRefusal(
                    'CONFLICT',
                    'Both assignments must be active and current or upcoming.',
                  );
                }
              }
              if (input.kind === 'TEMPORARY' && (input.validTo ?? '') < today) {
                throw new AccessRefusal(
                  'VALIDATION_FAILED',
                  'The request body is invalid.',
                  undefined,
                  {
                    errors: [
                      {
                        location: 'body',
                        path: 'validTo',
                        code: 'custom',
                        message: 'must not be in the past',
                      },
                    ],
                  },
                );
              }
              const named =
                input.kind === 'ONE_TIME'
                  ? await this.oneTimeDuties(tx, auth, input, approve, now, [lo, hi])
                  : { occurrences: [], coverage: [] };
              const occurrences = named.occurrences;
              const id = uuid7();
              const correlationId = getRequestContext()?.correlationId ?? null;
              await tx.$executeRaw`
                INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
                  program_a_id, program_b_id, kind, valid_from, valid_to, compatibility_statement,
                  reason, approver_scope, approved_by_id, correlation_id, approved_at)
                VALUES (${id}::uuid, ${input.personId}::uuid, ${lo}::uuid, ${hi}::uuid,
                        ${a.program_id}::uuid, ${b.program_id}::uuid,
                        ${input.kind}::overlap_authorization_kind, ${input.validFrom ?? null}::date,
                        ${input.validTo ?? null}::date,
                        ${redactFreeText(input.compatibilityStatement).slice(0, 500)},
                        ${redactFreeText(input.reason).slice(0, 500)},
                        ${approve.org ? 'ORGANIZATION' : 'PROGRAM'}, ${auth.user.id}::uuid,
                        ${correlationId}, ${effectiveAt}::timestamptz)`;
              if (occurrences.length > 0) {
                await tx.$executeRaw`
                  INSERT INTO overlap_authorization_occurrences (authorization_id, occurrence_id,
                    approved_start_at, approved_end_at)
                  SELECT ${id}::uuid, o.id, o.start_at, o.end_at FROM shift_occurrences o
                  WHERE o.id = ANY(${occurrences}::uuid[])`;
              }
              if (named.coverage.length > 0) {
                // Q3: the approved interval of each named coverage (immutable, P34B-1).
                await tx.$executeRaw`
                  INSERT INTO overlap_authorization_coverages (authorization_id, coverage_id,
                    approved_start_at, approved_end_at)
                  SELECT ${id}::uuid, c.id, c.start_at, c.end_at FROM coverage_assignments c
                  WHERE c.id = ANY(${named.coverage}::uuid[])`;
              }
              // Batch 4.5B-1 (Q2, AT74): the Person-days whose as-of classification the approval
              // can change (pieces at or after its instant: sessions owned by that date or the day
              // before), in this transaction. Never retroactive: earlier pieces are unchanged.
              const effectiveDate = localDate(effectiveAt, await this.timeZone(tx));
              // Review L3: through the authorization's last date (unbounded unless TEMPORARY):
              // future projections and early evidence are re-derived too (the Person's own rows).
              await requestPersonRederivation(tx, {
                personId: input.personId,
                ranges: [{ from: effectiveDate, to: input.validTo ?? null }],
                reason: 'OVERLAP_AUTHORIZED',
                sourceRef: id,
                at: effectiveAt,
              });
              const row = await this.loadAuthorization(tx, id);
              await this.audit.record(
                {
                  action: 'schedule.overlap.authorized',
                  outcome: 'SUCCESS',
                  actor: { type: 'USER', userId: auth.user.id },
                  subject: { type: 'overlap_authorization', id },
                  reason: redactFreeText(input.reason),
                  details: {
                    personId: input.personId,
                    assignmentIds: [lo, hi],
                    programIds: [a.program_id, b.program_id],
                    kind: input.kind,
                    validFrom: input.validFrom ?? null,
                    validTo: input.validTo ?? null,
                    occurrenceIds: occurrences,
                    coverageIds: named.coverage,
                    approverScope: approve.org ? 'ORGANIZATION' : 'PROGRAM',
                  },
                },
                tx,
              );
              return { status: 201, body: await this.toAuthorization(tx, row, today) };
            },
          );
        },
        { lock: 'shared' },
      ),
    );
  }

  /**
   * ONE_TIME duties: live, future, of the two assignments, at least one of each (O1). Batch
   * 3.4B (Q3): or coverage of the Person on one of the two assignments (live, not started;
   * never one whose covered duty the approver holds, R6).
   */
  private async oneTimeDuties(
    tx: Tx,
    auth: AuthContext,
    input: CreateOverlapAuthorizationRequest,
    approve: Coverage,
    now: Date,
    pair: [string, string],
  ): Promise<{ occurrences: string[]; coverage: string[] }> {
    const ids = [...new Set(input.occurrenceIds ?? [])].sort();
    const covIds = [...new Set(input.coverageIds ?? [])].sort();
    const covRows =
      covIds.length === 0
        ? []
        : await tx.$queryRaw<
            {
              id: string;
              assignment_id: string;
              person_id: string;
              holder_person_id: string;
              status: string;
              start_at: Date;
              management: string | null;
            }[]
          >`
            SELECT c.id, c.substitute_assignment_id AS assignment_id,
                   c.substitute_person_id AS person_id, c.holder_person_id,
                   c.status::text AS status, c.start_at,
                   CASE WHEN o.slot_id IS NOT NULL AND ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'))}
                        THEN 'ORGANIZATION' END AS management
            FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
            WHERE c.id = ANY(${covIds}::uuid[]) ORDER BY c.id FOR SHARE OF c`;
    const invalidCoverage = (message: string) =>
      new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [{ location: 'body', path: 'coverageIds', code: 'custom', message }],
      });
    if (
      covRows.length !== covIds.length ||
      covRows.some((c) => !pair.includes(c.assignment_id) || c.person_id !== input.personId)
    ) {
      throw invalidCoverage('each must be coverage of this person on one of the two assignments');
    }
    if (
      covRows.some(
        (c) => !['PROPOSED', 'DRAFT', 'CONFIRMED'].includes(c.status) || c.start_at <= now,
      )
    ) {
      throw invalidCoverage('each must be live coverage that has not started');
    }
    if (covRows.length > 0) {
      const me = await tx.$queryRaw<{ person_id: string | null }[]>`
        SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
      const mine = me[0]?.person_id ?? null;
      if (mine !== null && covRows.some((c) => c.holder_person_id === mine)) {
        throw new AccessRefusal(
          'FORBIDDEN',
          'You cannot authorize an overlap of coverage of your own duty. Ask another approver.',
          {
            action: 'access.escalation_blocked',
            details: { reason: 'self_overlap_approval', required: ['schedules.approve_overlap'] },
          },
        );
      }
    }
    const rows = await tx.$queryRaw<
      {
        id: string;
        assignment_id: string;
        status: string;
        start_at: Date;
        management: string | null;
      }[]
    >`
      SELECT o.id, o.assignment_id, o.status::text AS status, o.start_at,
             CASE WHEN o.slot_id IS NOT NULL AND ${slotNeedsOrganizationSql(Prisma.raw('o.slot_id'))}
                  THEN 'ORGANIZATION' END AS management
      FROM shift_occurrences o
      WHERE o.id = ANY(${ids}::uuid[]) ORDER BY o.id FOR SHARE OF o`;
    const invalid = (message: string) =>
      new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [{ location: 'body', path: 'occurrenceIds', code: 'custom', message }],
      });
    if (rows.length !== ids.length || rows.some((r) => !pair.includes(r.assignment_id))) {
      throw invalid('each must be a duty of one of the two assignments');
    }
    if (rows.some((r) => r.status === 'CANCELLED' || r.start_at <= now)) {
      throw invalid('each must be a live duty that has not started');
    }
    if (
      !pair.every(
        (p) =>
          rows.some((r) => r.assignment_id === p) || covRows.some((c) => c.assignment_id === p),
      )
    ) {
      throw invalid('name at least one duty or coverage of each assignment');
    }
    // Batch 4.5B-1 (PB8): `management` is ORGANIZATION when the slot's working OR published
    // management is (an approval must satisfy the classifier both before and after a pending
    // management change is published; neither an unpublished promotion nor an unpublished
    // demotion loosens the organization-level restriction).
    if ([...rows, ...covRows].some((r) => r.management === 'ORGANIZATION') && !approve.org) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'A duty of an organization-managed slot needs an organization-wide approver.',
        {
          action: 'access.denied',
          details: {
            required: ['schedules.approve_overlap'],
            where: 'overlap:organization_managed_slot',
          },
        },
      );
    }
    return { occurrences: ids, coverage: covIds };
  }

  private async loadAuthorization(reader: Reader, id: string): Promise<AuthorizationRow> {
    const rows = await reader.$queryRaw<AuthorizationRow[]>`
      SELECT id, person_id, assignment_a_id, assignment_b_id, program_a_id, program_b_id,
             kind::text AS kind, valid_from, valid_to, compatibility_statement, reason,
             approver_scope, approved_by_id, approved_at, status::text AS status, revoked_by_id,
             revoked_at, revoke_reason, version
      FROM overlap_authorizations WHERE id = ${id}::uuid`;
    const row = rows[0];
    if (!row) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_AUTHORIZATION);
    return row;
  }

  // -------------------------------------------------------------------------
  // POST /schedules/overlap-authorizations/:id/revoke
  // -------------------------------------------------------------------------

  async revoke(
    auth: AuthContext,
    id: string,
    input: RevokeOverlapAuthorizationRequest,
  ): Promise<RevokeOverlapAuthorizationResponse> {
    const owner = await this.prisma.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM overlap_authorizations WHERE id = ${id}::uuid`;
    const personId = owner[0]?.person_id ?? '00000000-0000-0000-0000-000000000000';
    return this.mapErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const approve = await OverlapService.approveCoverage(tx, auth, grants);
          const acc = await scheduleAccess(tx, auth, grants);
          const now = this.clock.now();
          const today = localDate(now, await this.timeZone(tx));
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${personId}::uuid FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM overlap_authorizations WHERE id = ${id}::uuid FOR UPDATE`;
          // Batch 4.5B-1 (Q5): the revocation takes effect at an application-clock instant read
          // after the Person lock (the evidence clock), not at the transaction start.
          const effectiveAt = this.clock.now();
          const row = await this.loadAuthorization(tx, id);
          // Both assignments must be visible to the caller with the recorded programs (else it
          // does not exist for them; the same predicate as the list, review L2).
          const vis = await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM overlap_authorizations x
            JOIN assignments a ON a.id = x.assignment_a_id
            JOIN assignments b ON b.id = x.assignment_b_id
            WHERE x.id = ${id}::uuid
              AND ${scheduleVisibleSql(acc, 'a', today, 'x.program_a_id')}
              AND ${scheduleVisibleSql(acc, 'b', today, 'x.program_b_id')}`;
          if ((vis[0]?.n ?? 0) !== 1) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_AUTHORIZATION);
          await this.assertApprover(
            tx,
            auth,
            approve,
            row.person_id,
            [row.program_a_id, row.program_b_id],
            {
              type: 'overlap_authorization',
              id,
            },
          );
          // Review L3: an organization-scope authorization (it may cover organization-managed
          // slot duties) is revoked only at organization scope, as only that scope creates it.
          if (row.approver_scope === 'ORGANIZATION' && !approve.org) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'This authorization was approved organization-wide; only an organization-wide approver can revoke it.',
              {
                action: 'access.denied',
                subject: { type: 'overlap_authorization', id },
                details: {
                  required: ['schedules.approve_overlap'],
                  where: 'overlap:organization_authorization',
                },
              },
            );
          }
          if (row.version !== input.version) {
            throw new AccessRefusal(
              'CONFLICT',
              'The record was changed by someone else. Reload it and try again.',
            );
          }
          if (row.status !== 'ACTIVE') {
            throw new AccessRefusal('CONFLICT', 'The authorization is already revoked.');
          }
          // Future published overlaps this authorization makes legitimate now.
          const before = (
            await overlapPairs(tx, { kind: 'PUBLISHED' }, { personIds: [row.person_id], from: now })
          ).filter((r) => r.authorization_id === id);
          await tx.$executeRaw`
            UPDATE overlap_authorizations SET status = 'REVOKED', revoked_by_id = ${auth.user.id}::uuid,
              revoked_at = ${effectiveAt}::timestamptz,
              revoke_reason = ${redactFreeText(input.reason).slice(0, 500)},
              version = version + 1
            WHERE id = ${id}::uuid`;
          // Batch 4.5B-1 (Q2, AT74): the Person-days whose as-of classification the revocation
          // changes (pieces at or after its instant), in this transaction.
          const effectiveDate = localDate(effectiveAt, await this.timeZone(tx));
          await requestPersonRederivation(tx, {
            personId: row.person_id,
            ranges: [
              {
                from: effectiveDate,
                to: row.valid_to ? fromDbDate(row.valid_to) : null,
              },
            ],
            reason: 'OVERLAP_REVOKED',
            sourceRef: id,
            at: effectiveAt,
          });
          const after = await overlapPairs(
            tx,
            { kind: 'PUBLISHED' },
            {
              personIds: [row.person_id],
              onlyIds: before.map((r) => r.x_id),
              from: now,
            },
          );
          const stillCovered = new Set(
            after.filter((r) => r.authorization_id !== null).map((r) => `${r.x_id}|${r.y_id}`),
          );
          const affectedRows = before.filter((r) => !stillCovered.has(`${r.x_id}|${r.y_id}`));
          const access = await OverlapService.sideAccess(tx, acc, today, [
            ...new Set(affectedRows.flatMap((r) => [r.x_id, r.y_id])),
          ]);
          const affected = OverlapService.project(
            affectedRows.map((r) => ({ ...r, authorization_id: null })),
            'PUBLISHED',
            access,
          );
          // D-5 (P33-14): the affected overlaps can carry BUSY sides; audited in this
          // transaction (fail closed: no event, no revocation).
          await recordBusyDisclosure(
            this.audit,
            auth,
            'overlap_revoke',
            OverlapService.busyTally(affected),
            { authorizationId: id },
            tx,
          );
          await this.audit.record(
            {
              action: 'schedule.overlap.revoked',
              outcome: 'SUCCESS',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'overlap_authorization', id },
              reason: redactFreeText(input.reason),
              details: {
                personId: row.person_id,
                assignmentIds: [row.assignment_a_id, row.assignment_b_id],
                kind: row.kind,
                affectedPublishedOverlaps: affectedRows.length,
              },
            },
            tx,
          );
          return {
            authorization: await this.toAuthorization(
              tx,
              await this.loadAuthorization(tx, id),
              today,
            ),
            affected: { count: affected.length, overlaps: affected },
          };
        },
        { lock: 'shared' },
      ),
    );
  }

  /** Database refusals of approvals: duplicates (O4), self (trigger), lifecycle races. */
  private async mapErrors<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      const cause = databaseCause(error);
      if (
        (cause.code === '23505' &&
          cause.message?.includes('overlap_authorizations_standing_key')) ||
        (cause.code === '23P01' && cause.message?.includes('overlap_authorizations_temporary_key'))
      ) {
        throw new AppException('CONFLICT', {
          detail: 'An active authorization already covers this pair of assignments (and dates).',
        });
      }
      if (cause.code === '23514' && cause.message?.includes('overlap_authorization_self')) {
        throw new AppException('FORBIDDEN', {
          detail: 'You cannot authorize or revoke an overlap of your own duties.',
        });
      }
      if (cause.code === '23514' && cause.message?.includes('overlap_authorization:')) {
        throw new AppException('CONFLICT', {
          detail: 'The assignments or duties changed at the same time. Reload and try again.',
        });
      }
      if (cause.code === '40P01' || cause.code === '40001' || cause.code === 'P2028') {
        throw new AppException('CONFLICT', {
          detail: 'The schedule changed at the same time. Reload and try again.',
        });
      }
      throw error;
    }
  }
}
