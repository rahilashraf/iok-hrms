import { Injectable } from '@nestjs/common';
import {
  type AwaitingResponse,
  awaitingResponseSchema,
  type DiscardChangeRequest,
  type Publication,
  type PublicationItemView,
  type PublicationListQuery,
  type PublicationListResponse,
  type PublicationPreview,
  type PublicationPreviewQuery,
  type PublicationProblem,
  publicationSchema,
  type PublishRequest,
  SCHEDULE_MAX_RANGE_DAYS,
  type ShiftOccurrence,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  assignmentCoveredSql,
  type Coverage,
  coverageFor,
  minorOkSql,
  nonSelf,
  reaches,
} from '../workforce/scope-coverage.js';
import {
  itemView,
  type PendingRow,
  planUnits,
  publicationWarnings,
  type Unit,
} from './publication-plan.js';
import {
  eligibilityOutcome,
  enforcementActive,
  evaluateDuties,
  findingsOf,
} from './eligibility.js';
import { publicationOverlapCheck } from './overlap-detection.js';
import { writePublication } from './publication-writer.js';
import { type ScheduleAccess, scheduleAccess, scheduleVisibleSql } from './scheduling-access.js';
import { mapScheduleDatabaseErrors, SchedulingService } from './scheduling.service.js';
import { daysBetween } from './wall-time.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const HOURS_72 = 72 * 60 * 60 * 1000;
const NOT_FOUND_PROGRAM = 'No program with this ID.';

/** Publication reach: `schedules.publish` plus the read side it depends on. */
interface PublishAccess {
  readonly publish: Coverage;
  readonly acc: ScheduleAccess;
}

/**
 * Schedule publication (Phase 3, Batch 3.2; S7, S8, S10, R6/S39; API-CONTRACTS §3, §9.4).
 *
 * **What is pending.** A duty or slot whose working revision is not its published revision,
 * except never-published cancelled drafts (nothing to publish). Change: `ADDED` (never
 * published), `CANCELLED` (the working copy is cancelled), otherwise `CHANGED`.
 *
 * **Units.** A responsibility slot and its pending duties, and a reassignment's predecessor
 * cancellation and successor, publish together (S40, R13): naming one duty publishes its unit.
 *
 * **Authorized set.** Only what the publisher may publish: `schedules.publish` covering the
 * duty's assignment (organization, the program, or supervised assignments) with its frozen
 * program, age protection allowing the Person (`workforce.read_minors`), and organization
 * scope for organization-managed slots. A unit with any member outside that set is withheld
 * silently: it stays pending for another publisher and nothing about it (not even a count) is
 * returned below organization scope (F3).
 *
 * **Blocking problems** (`422 PUBLICATION_BLOCKED`, nothing published): `SELF_INVOLVED` (the
 * caller's own duty; resend with `excludeSelfInvolved`), `PUBLISHED_OVERLAP` (I2 would be
 * violated), `OVERLAP_UNAUTHORIZED` (Batch 3.3: an overlap with another assignment of the Person
 * without a valid authorization after publishing) and `NOT_PENDING` (a named duty is not a
 * pending change the caller may publish).
 * **Warnings** (`409 WARNINGS_UNACKNOWLEDGED` until acknowledged): `SELF_PREPARED`,
 * `STARTED_DUTY_CHANGE` (owner decision W) and `OVERLAP_DIFFERENT_LOCATIONS` (Batch 3.3).
 *
 * **Atomic and idempotent.** One transaction under the shared access lock; `Idempotency-Key`
 * required; a replay returns the stored publication. Lock order (ARCHITECTURE §10, extended):
 * access lock → idempotency key → program `FOR SHARE` → the program's timetable advisory lock
 * → Persons `FOR UPDATE` (ascending) → slots → duties (ascending). The plan is recomputed under
 * the locks; the preview is advisory.
 */
@Injectable()
export class PublicationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly scheduling: SchedulingService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Access
  // -------------------------------------------------------------------------

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  private async publishAccess(
    reader: Reader,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
  ): Promise<PublishAccess> {
    const c = await coverageFor(reader, auth.user.id, nonSelf(grants), ['schedules.publish']);
    return { publish: c['schedules.publish'], acc: await scheduleAccess(reader, auth, grants) };
  }

  /** The program exists (`404`) and `schedules.publish` covers it as a whole (`403`). */
  private async assertProgramPublisher(
    reader: Reader,
    pa: PublishAccess,
    programId: string,
  ): Promise<void> {
    const rows = await reader.$queryRaw<{ id: string }[]>`
      SELECT id FROM programs WHERE id = ${programId}::uuid`;
    if (rows.length === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_PROGRAM);
    if (!(pa.publish.org || pa.publish.programs.includes(programId))) {
      throw new AccessRefusal('FORBIDDEN', 'You cannot publish this program’s schedule.', {
        action: 'access.denied',
        subject: { type: 'program', id: programId },
        details: { required: ['schedules.publish'], where: 'publication:program' },
      });
    }
  }

  private static assertRange(from: string, to: string): void {
    if (daysBetween(from, to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      throw new AccessRefusal('VALIDATION_FAILED', 'The request is invalid.', undefined, {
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
  }

  /** SQL: the caller may publish the duty `o` of assignment `a` (frozen program, minors). */
  private static publishableDutySql(pa: PublishAccess, today: string): Prisma.Sql {
    if (!reaches(pa.publish)) return Prisma.sql`FALSE`;
    const sameProgram = pa.publish.org ? Prisma.sql`TRUE` : Prisma.sql`o.program_id = a.program_id`;
    return Prisma.sql`(${assignmentCoveredSql(pa.publish, 'a', today)} AND ${sameProgram}
      AND ${scheduleVisibleSql(pa.acc, 'a', today, 'o.program_id')}
      AND ${minorOkSql(pa.acc.minors, Prisma.raw('a.person_id'), today)}
      AND (o.slot_id IS NULL OR s.management = 'PROGRAM' OR ${pa.publish.org}))`;
  }

  // -------------------------------------------------------------------------
  // The pending set and the plan
  // -------------------------------------------------------------------------

  private async pending(
    reader: Reader,
    pa: PublishAccess,
    programId: string,
    from: string,
    to: string,
    today: string,
  ): Promise<PendingRow[]> {
    const slots = await reader.$queryRaw<PendingRow[]>`
      SELECT 'SLOT' AS subject_type, s.id, s.program_id, NULL::uuid AS assignment_id,
             NULL::uuid AS person_id, s.id AS slot_id, NULL::uuid AS succeeds_id, s.series_key,
             s.local_date, s.local_start_time, s.local_end_time, NULL::text AS label,
             s.status::text AS status, s.revision, s.published_revision, s.start_at,
             NULL::timestamptz AS published_start_at, false AS self_prepared, s.updated_at,
             (s.management = 'PROGRAM' OR ${pa.publish.org}) AS publishable,
             CASE WHEN pr.revision IS NULL THEN ARRAY[]::text[] ELSE array_remove(ARRAY[
               CASE WHEN pr.start_at <> s.start_at OR pr.end_at <> s.end_at THEN 'time' END,
               CASE WHEN pr.work_location_id IS DISTINCT FROM s.work_location_id THEN 'workLocationId' END,
               CASE WHEN pr.holder_mode <> s.holder_mode THEN 'holderMode' END,
               CASE WHEN pr.management <> s.management THEN 'management' END,
               CASE WHEN pr.status <> s.status THEN 'status' END], NULL) END AS changed_fields
      FROM responsibility_slots s
      LEFT JOIN responsibility_slot_revisions pr
        ON pr.slot_id = s.id AND pr.revision = s.published_revision
      WHERE s.program_id = ${programId}::uuid
        AND s.local_date BETWEEN ${from}::date AND ${to}::date
        AND s.published_revision IS DISTINCT FROM s.revision
        AND NOT (s.published_revision IS NULL AND s.status = 'CANCELLED')`;
    const duties = await reader.$queryRaw<PendingRow[]>`
      SELECT 'OCCURRENCE' AS subject_type, o.id, o.program_id, o.assignment_id, o.person_id,
             o.slot_id, o.succeeds_occurrence_id AS succeeds_id, s.series_key, o.local_date,
             o.local_start_time, o.local_end_time, o.label, o.status::text AS status, o.revision,
             o.published_revision, o.start_at, o.published_start_at, o.self_prepared,
             o.updated_at,
             ${PublicationService.publishableDutySql(pa, today)} AS publishable,
             CASE WHEN pr.revision IS NULL THEN ARRAY[]::text[] ELSE array_remove(ARRAY[
               CASE WHEN pr.start_at <> o.start_at OR pr.end_at <> o.end_at THEN 'time' END,
               CASE WHEN pr.work_location_id IS DISTINCT FROM o.work_location_id THEN 'workLocationId' END,
               CASE WHEN pr.label IS DISTINCT FROM o.label THEN 'label' END,
               CASE WHEN pr.status <> o.status THEN 'status' END], NULL) END AS changed_fields
      FROM shift_occurrences o
      JOIN assignments a ON a.id = o.assignment_id
      LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      LEFT JOIN shift_occurrence_revisions pr
        ON pr.occurrence_id = o.id AND pr.revision = o.published_revision
      WHERE o.program_id = ${programId}::uuid
        AND o.local_date BETWEEN ${from}::date AND ${to}::date
        AND o.published_revision IS DISTINCT FROM o.revision
        AND NOT (o.published_revision IS NULL AND o.status = 'CANCELLED')`;
    return [...slots, ...duties];
  }

  /** I2 precheck: duties in `ids` whose published interval would overlap another live one. */
  private static async overlaps(reader: Reader, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await reader.$queryRaw<{ id: string }[]>`
      WITH sel AS (SELECT unnest(${ids}::uuid[]) AS id)
      SELECT DISTINCT x.id FROM shift_occurrences x
      JOIN sel ON sel.id = x.id
      JOIN shift_occurrences y ON y.assignment_id = x.assignment_id AND y.id <> x.id
      WHERE x.status <> 'CANCELLED'
        AND CASE WHEN y.id IN (SELECT id FROM sel)
                 THEN y.status <> 'CANCELLED'
                      AND tstzrange(y.start_at, y.end_at, '[)') && tstzrange(x.start_at, x.end_at, '[)')
                 ELSE y.published_live
                      AND tstzrange(y.published_start_at, y.published_end_at, '[)')
                          && tstzrange(x.start_at, x.end_at, '[)') END
      ORDER BY x.id`;
    return rows.map((r) => r.id);
  }

  private static async callerPerson(reader: Reader, auth: AuthContext): Promise<string | null> {
    const rows = await reader.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    return rows[0]?.person_id ?? null;
  }

  /**
   * R6.4 configuration warning: whether any OTHER active account (not linked to the caller's
   * Person) holds `schedules.publish` (with `schedules.read`) at organization scope or for the
   * program. Advisory only; the publish path re-checks everything.
   */
  private async otherPublisherAvailable(
    reader: Reader,
    auth: AuthContext,
    programId: string,
    callerPersonId: string | null,
  ): Promise<boolean> {
    const now = this.clock.now();
    const rows = await reader.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM users u
        JOIN user_role_grants g ON g.user_id = u.id
        JOIN roles r ON r.id = g.role_id AND r.is_active AND g.scope_type = ANY (r.grantable_scopes)
        WHERE u.id <> ${auth.user.id}::uuid AND u.status = 'ACTIVE'
          AND u.person_id IS DISTINCT FROM ${callerPersonId}::uuid
          AND g.revoked_at IS NULL AND g.valid_from <= ${now}::timestamptz
          AND (g.valid_until IS NULL OR g.valid_until > ${now}::timestamptz)
          AND (g.scope_type = 'ORGANIZATION'
               OR (g.scope_type = 'PROGRAM' AND g.scope_id = ${programId}::uuid))
          AND EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id
                      AND rp.permission_key = 'schedules.publish')
          AND EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id
                      AND rp.permission_key = 'schedules.read')) AS ok`;
    return rows[0]?.ok === true;
  }

  // -------------------------------------------------------------------------
  // GET /schedules/publications/preview
  // -------------------------------------------------------------------------

  async preview(auth: AuthContext, q: PublicationPreviewQuery): Promise<PublicationPreview> {
    return this.read(async () => {
      PublicationService.assertRange(q.from, q.to);
      const grants = await this.authz.grantsFor(auth);
      const pa = await this.publishAccess(this.prisma, auth, grants);
      await this.assertProgramPublisher(this.prisma, pa, q.programId);
      const now = this.clock.now();
      const today = localDate(now, await this.timeZone(this.prisma));
      const callerPersonId = await PublicationService.callerPerson(this.prisma, auth);
      const rows = await this.pending(this.prisma, pa, q.programId, q.from, q.to, today);
      const plan = planUnits(rows, callerPersonId);
      const added: PublicationItemView[] = [];
      const changed: PublicationItemView[] = [];
      const cancelled: PublicationItemView[] = [];
      const blocking: PublicationProblem[] = [];
      const all: PendingRow[] = [];
      let selfCount = 0;
      for (const unit of plan.units) {
        for (const m of unit.members) {
          const v = itemView(m, unit.key, now);
          (v.change === 'ADDED' ? added : v.change === 'CHANGED' ? changed : cancelled).push(v);
          all.push(m);
          if (m.subject_type === 'OCCURRENCE' && m.person_id === callerPersonId) {
            selfCount += 1;
            blocking.push({ code: 'SELF_INVOLVED', subjectType: 'OCCURRENCE', subjectId: m.id });
          }
        }
      }
      const allDuties = all.filter((m) => m.subject_type === 'OCCURRENCE').map((m) => m.id);
      for (const id of await PublicationService.overlaps(this.prisma, allDuties)) {
        blocking.push({ code: 'PUBLISHED_OVERLAP', subjectType: 'OCCURRENCE', subjectId: id });
      }
      // Batch 3.3 (S9): overlaps with the Person's other assignments after publishing everything.
      const overlap = await publicationOverlapCheck(this.prisma, allDuties, allDuties);
      for (const id of overlap.unauthorized) {
        blocking.push({ code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: id });
      }
      const warnings = publicationWarnings(all, now);
      if (overlap.differentLocations.length > 0) {
        warnings.push({
          code: 'OVERLAP_DIFFERENT_LOCATIONS',
          subjectIds: overlap.differentLocations,
        });
      }
      // Batch 3.4A (S35, R11.4): the holders' eligibility, displayed before activation.
      const active = await enforcementActive(this.prisma);
      const evaluated = await evaluateDuties(
        this.prisma,
        all
          .filter((m) => m.subject_type === 'OCCURRENCE' && m.status !== 'CANCELLED')
          .map((m) => m.id),
      );
      const eligibility = eligibilityOutcome(evaluated, active);
      blocking.push(...eligibility.problems);
      warnings.push(...eligibility.warnings);
      return {
        programId: q.programId,
        from: q.from,
        to: q.to,
        added,
        changed,
        cancelled,
        blocking,
        warnings,
        selfInvolved: {
          count: selfCount,
          otherPublisherAvailable:
            selfCount === 0
              ? true
              : await this.otherPublisherAvailable(this.prisma, auth, q.programId, callerPersonId),
        },
        eligibilityEnforcement: active ? 'ACTIVE' : 'NOT_ACTIVE',
        eligibility: evaluated.flatMap((d) => findingsOf(d)),
      };
    });
  }

  /** Reads outside a mutation: an AccessRefusal becomes its problem (and audit, if any). */
  private async read<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      throw new AppException(error.code, { detail: error.detail, ...error.options });
    }
  }

  // -------------------------------------------------------------------------
  // POST /schedules/publications
  // -------------------------------------------------------------------------

  async publish(
    auth: AuthContext,
    input: PublishRequest,
    key: string | null,
  ): Promise<IdempotentResult<Publication>> {
    if (key === null) {
      throw new AppException('VALIDATION_FAILED', {
        detail: 'An Idempotency-Key header (a UUID) is required to publish.',
      });
    }
    PublicationService.assertRangeOrThrow(input.from, input.to);
    return mapScheduleDatabaseErrors(
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const pa = await this.publishAccess(tx, auth, grants);
          await this.assertProgramPublisher(tx, pa, input.programId);
          // The stored (replayed) response is the publication without its items; the items are
          // read back from the append-only item table, so a replay returns exactly the same
          // body while the stored row stays small (idempotency responses are capped at 64 KB).
          const result = await this.idempotency.run(
            tx,
            {
              actorUserId: auth.user.id,
              key,
              scope: 'POST /schedules/publications',
              body: input,
            },
            // Bodies stored before Batch 3.4A carry no enforcement state (it was NOT_ACTIVE).
            (stored) =>
              publicationSchema.parse({
                eligibilityEnforcement: 'NOT_ACTIVE',
                ...(stored as Record<string, unknown>),
              }),
            async () => {
              const full = await this.publishLocked(tx, auth, pa, input);
              return { status: 201, body: { ...full, items: [] } };
            },
          );
          return { ...result, body: await PublicationService.withItems(tx, result.body) };
        },
        { lock: 'shared', transaction: { maxWait: 10_000, timeout: 60_000 } },
      ),
    );
  }

  private static assertRangeOrThrow(from: string, to: string): void {
    try {
      PublicationService.assertRange(from, to);
    } catch (error) {
      if (error instanceof AccessRefusal) {
        throw new AppException(error.code, { detail: error.detail, ...error.options });
      }
      throw error;
    }
  }

  private async publishLocked(
    tx: Tx,
    auth: AuthContext,
    pa: PublishAccess,
    input: PublishRequest,
  ): Promise<Publication> {
    const now = this.clock.now();
    const today = localDate(now, await this.timeZone(tx));
    // Lock order: program FOR SHARE (deactivation waits), the timetable lock (slot saves),
    // then Persons, slots and duties.
    await tx.$queryRaw`SELECT id FROM programs WHERE id = ${input.programId}::uuid FOR SHARE`;
    await tx.$queryRaw`
      SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`timetable:${input.programId}`}, 0))`;
    const locked = await this.lockPersons(tx, input.programId, input.from, input.to);
    const callerPersonId = await PublicationService.callerPerson(tx, auth);
    let rows = await this.pending(tx, pa, input.programId, input.from, input.to, today);
    // Security review M1 (3.3): a duty created for another Person after the first lock is
    // included only once its Person is locked too (Persons before slots and duties, the
    // schedule-write lock order), so approval and revocation for it serialize with us.
    for (let round = 0; round < 3; round++) {
      const extra = [
        ...new Set(rows.map((r) => r.person_id).filter((p): p is string => p !== null)),
      ].filter((p) => !locked.has(p));
      if (extra.length === 0) break;
      await PublicationService.lockPersonIds(tx, extra, locked);
      rows = await this.pending(tx, pa, input.programId, input.from, input.to, today);
    }
    const slotIds = rows
      .filter((r) => r.subject_type === 'SLOT')
      .map((r) => r.id)
      .sort();
    const dutyIds = rows
      .filter((r) => r.subject_type === 'OCCURRENCE')
      .map((r) => r.id)
      .sort();
    if (slotIds.length > 0) {
      await tx.$queryRaw`SELECT id FROM responsibility_slots WHERE id = ANY(${slotIds}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    if (dutyIds.length > 0) {
      await tx.$queryRaw`SELECT id FROM shift_occurrences WHERE id = ANY(${dutyIds}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    // Recompute under the locks (a change that committed while we waited is included or
    // excluded exactly as its final state says).
    rows = await this.pending(tx, pa, input.programId, input.from, input.to, today);
    const plan = planUnits(rows, callerPersonId);

    // Select the units: all, or those containing the named duties.
    const problems: PublicationProblem[] = [];
    let units = plan.units;
    if (input.occurrenceIds) {
      const unitOf = new Map<string, Unit>();
      for (const u of plan.units) {
        for (const m of u.members) if (m.subject_type === 'OCCURRENCE') unitOf.set(m.id, u);
      }
      const chosen = new Map<string, Unit>();
      for (const id of [...new Set(input.occurrenceIds)].sort()) {
        const u = unitOf.get(id);
        if (!u) problems.push({ code: 'NOT_PENDING', subjectType: 'OCCURRENCE', subjectId: id });
        else chosen.set(u.key, u);
      }
      units = plan.units.filter((u) => chosen.has(u.key));
    }
    if (input.excludeSelfInvolved) units = units.filter((u) => !plan.selfUnits.has(u.key));
    for (const u of units) {
      if (!plan.selfUnits.has(u.key)) continue;
      for (const m of u.members) {
        if (m.subject_type === 'OCCURRENCE' && m.person_id === callerPersonId) {
          problems.push({ code: 'SELF_INVOLVED', subjectType: 'OCCURRENCE', subjectId: m.id });
        }
      }
    }
    const members = units.flatMap((u) => u.members);
    // M1 backstop: every published duty's Person is locked; otherwise retry (nothing written).
    if (members.some((m) => m.person_id !== null && !locked.has(m.person_id))) {
      throw new AccessRefusal(
        'CONFLICT',
        'The schedule changed while publishing. Nothing was published; publish again.',
      );
    }
    const duties = members.filter((m) => m.subject_type === 'OCCURRENCE').map((m) => m.id);
    const slots = members.filter((m) => m.subject_type === 'SLOT').map((m) => m.id);
    await PublicationService.lockAsPlanned(tx, members);
    for (const id of await PublicationService.overlaps(tx, duties)) {
      problems.push({ code: 'PUBLISHED_OVERLAP', subjectType: 'OCCURRENCE', subjectId: id });
    }
    // Batch 3.3 (S9, S10): an overlap with another assignment of the same Person is published
    // only under a valid authorization, re-evaluated here under the Person locks (which also
    // serialize approval and revocation). The other side is never disclosed.
    const overlap = await publicationOverlapCheck(tx, duties, duties);
    for (const id of overlap.unauthorized) {
      problems.push({ code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: id });
    }
    // Batch 3.4A (R3, S35): once enforcement is active, every live duty's holder must meet the
    // BLOCKING (and unclassified) requirements on the duty's dates; no override. Evaluated here
    // under the Person locks, at the working values being published.
    const eligibility = eligibilityOutcome(
      await evaluateDuties(
        tx,
        members
          .filter((m) => m.subject_type === 'OCCURRENCE' && m.status !== 'CANCELLED')
          .map((m) => m.id),
      ),
      await enforcementActive(tx),
    );
    problems.push(...eligibility.problems);
    if (problems.length > 0) {
      throw new AccessRefusal(
        'PUBLICATION_BLOCKED',
        'Nothing was published: resolve the listed problems and publish again.',
        {
          action: 'schedule.publication.blocked',
          subject: { type: 'program', id: input.programId },
          details: {
            from: input.from,
            to: input.to,
            problems: problems.map((p) => p.code),
            count: problems.length,
          },
        },
        { schedule: { publicationProblems: problems } },
      );
    }
    const warnings = publicationWarnings(members, now);
    if (overlap.differentLocations.length > 0) {
      warnings.push({
        code: 'OVERLAP_DIFFERENT_LOCATIONS',
        subjectIds: overlap.differentLocations,
      });
    }
    warnings.push(...eligibility.warnings);
    const acknowledged = new Set(input.acknowledgeWarnings ?? []);
    const missing = warnings.filter((w) => !acknowledged.has(w.code));
    // Security review M1 (R3.2): acknowledging an eligibility warning needs a reason.
    if (
      missing.length === 0 &&
      eligibility.warnings.length > 0 &&
      !input.eligibilityAcknowledgementReason
    ) {
      throw new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
        errors: [
          {
            location: 'body',
            path: 'eligibilityAcknowledgementReason',
            code: 'custom',
            message: 'is required when eligibility warnings are acknowledged',
          },
        ],
      });
    }
    if (missing.length > 0) {
      throw new AccessRefusal(
        'WARNINGS_UNACKNOWLEDGED',
        'Acknowledge the listed warnings (acknowledgeWarnings) and publish again. Nothing was published.',
        undefined,
        { schedule: { publicationWarnings: missing } },
      );
    }
    const written = await writePublication(tx, {
      kind: 'MANUAL',
      programId: input.programId,
      from: input.from,
      to: input.to,
      narrowed: input.occurrenceIds !== undefined,
      excludedSelfInvolved: input.excludeSelfInvolved === true,
      warningsAcknowledged: warnings.map((w) => w.code),
      eligibilityAcknowledgementReason:
        eligibility.warnings.length > 0 && input.eligibilityAcknowledgementReason
          ? redactFreeText(input.eligibilityAcknowledgementReason).slice(0, 500)
          : null,
      occurrenceIds: duties,
      slotIds: slots,
      actorUserId: auth.user.id,
    });
    const count = (c: string) => written.items.filter((i) => i.change === c).length;
    await this.audit.record(
      {
        action: 'schedule.published',
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'schedule_publication', id: written.id },
        details: {
          programId: input.programId,
          from: input.from,
          to: input.to,
          itemCount: written.items.length,
          added: count('ADDED'),
          changed: count('CHANGED'),
          cancelled: count('CANCELLED'),
          narrowed: input.occurrenceIds !== undefined,
          excludedSelfInvolved: input.excludeSelfInvolved === true,
          warningsAcknowledged: warnings.map((w) => w.code),
        },
        ...(eligibility.warnings.length > 0 && input.eligibilityAcknowledgementReason
          ? { reason: input.eligibilityAcknowledgementReason }
          : {}),
      },
      tx,
    );
    return {
      id: written.id,
      kind: 'MANUAL',
      programId: input.programId,
      from: input.from,
      to: input.to,
      narrowed: input.occurrenceIds !== undefined,
      excludedSelfInvolved: input.excludeSelfInvolved === true,
      warningsAcknowledged: warnings.map((w) => w.code),
      eligibilityEnforcement: written.eligibilityEnforcement,
      itemCount: written.items.length,
      items: written.items.map((i) => ({
        subjectType: i.subjectType,
        subjectId: i.subjectId,
        revision: i.revision,
        change: i.change,
      })),
      publishedById: auth.user.id,
      publishedAt: written.publishedAt.toISOString(),
      coverage: 'AUTHORIZED_ITEMS_ONLY',
      remainingPending: await PublicationService.remainingVisible(
        tx,
        pa.acc,
        input.programId,
        input.from,
        input.to,
        today,
      ),
    };
  }

  /**
   * Owner acceptance of P32-1: the pending changes left in the range that the caller can SEE
   * (duties through the read visibility predicate with age protection; organization-managed
   * slots only at organization scope, as in the history). Hidden items are never counted.
   */
  private static async remainingVisible(
    tx: Tx,
    acc: ScheduleAccess,
    programId: string,
    from: string,
    to: string,
    today: string,
  ): Promise<number> {
    const rows = await tx.$queryRaw<{ n: number }[]>`
      SELECT (
        (SELECT count(*) FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
         WHERE o.program_id = ${programId}::uuid
           AND o.local_date BETWEEN ${from}::date AND ${to}::date
           AND o.published_revision IS DISTINCT FROM o.revision
           AND NOT (o.published_revision IS NULL AND o.status = 'CANCELLED')
           AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')})
        +
        (SELECT count(*) FROM responsibility_slots s
         WHERE s.program_id = ${programId}::uuid
           AND s.local_date BETWEEN ${from}::date AND ${to}::date
           AND s.published_revision IS DISTINCT FROM s.revision
           AND NOT (s.published_revision IS NULL AND s.status = 'CANCELLED')
           AND (s.management = 'PROGRAM' OR ${acc.read.org}))
      )::int AS n`;
    return rows[0]?.n ?? 0;
  }

  /** A publication's items, in the order they were written (slots, then duties, by id). */
  private static async withItems(tx: Tx, p: Publication): Promise<Publication> {
    const items = await tx.$queryRaw<
      {
        subject_type: 'OCCURRENCE' | 'SLOT';
        subject_id: string;
        subject_revision: number;
        change: 'ADDED' | 'CHANGED' | 'CANCELLED';
      }[]
    >`
      SELECT subject_type::text AS subject_type, subject_id, subject_revision, change::text AS change
      FROM schedule_publication_items WHERE publication_id = ${p.id}::uuid
      ORDER BY (subject_type = 'SLOT') DESC, subject_id`;
    return {
      ...p,
      items: items.map((i) => ({
        subjectType: i.subject_type,
        subjectId: i.subject_id,
        revision: i.subject_revision,
        change: i.change,
      })),
    };
  }

  /**
   * Review L4: every planned row is locked (rows that became pending after the first read
   * included) and must still be at the planned revision; otherwise the request is a retryable
   * `409 CONFLICT` and nothing is published (never a revision the plan did not check).
   */
  private static async lockAsPlanned(tx: Tx, members: PendingRow[]): Promise<void> {
    const check = async (
      table: 'shift_occurrences' | 'responsibility_slots',
      rows: PendingRow[],
    ) => {
      if (rows.length === 0) return;
      const ids = rows.map((r) => r.id).sort();
      const current =
        table === 'shift_occurrences'
          ? await tx.$queryRaw<{ id: string; revision: number }[]>`
              SELECT id, revision FROM shift_occurrences WHERE id = ANY(${ids}::uuid[])
              ORDER BY id FOR UPDATE`
          : await tx.$queryRaw<{ id: string; revision: number }[]>`
              SELECT id, revision FROM responsibility_slots WHERE id = ANY(${ids}::uuid[])
              ORDER BY id FOR UPDATE`;
      const now = new Map(current.map((r) => [r.id, r.revision]));
      if (rows.some((r) => now.get(r.id) !== r.revision)) {
        throw new AccessRefusal(
          'CONFLICT',
          'The schedule changed while it was being published. Review the preview and try again.',
        );
      }
    };
    await check(
      'responsibility_slots',
      members.filter((m) => m.subject_type === 'SLOT'),
    );
    await check(
      'shift_occurrences',
      members.filter((m) => m.subject_type === 'OCCURRENCE'),
    );
  }

  /**
   * Locks the Persons of the program's pending duties in the range, ascending. A duty created
   * for another Person after this read is caught by the recomputation: its Person's writer held
   * that Person's lock and committed before we read, or is not yet visible and stays pending.
   */
  private async lockPersons(
    tx: Tx,
    programId: string,
    from: string,
    to: string,
  ): Promise<Set<string>> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM persons WHERE id IN (
        SELECT DISTINCT o.person_id FROM shift_occurrences o
        WHERE o.program_id = ${programId}::uuid
          AND o.local_date BETWEEN ${from}::date AND ${to}::date
          AND o.published_revision IS DISTINCT FROM o.revision)
      ORDER BY id FOR UPDATE`;
    return new Set(rows.map((r) => r.id));
  }

  /** Locks more Persons (ascending), adding them to `locked`. */
  private static async lockPersonIds(tx: Tx, ids: string[], locked: Set<string>): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM persons WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    for (const r of rows) locked.add(r.id);
  }

  // -------------------------------------------------------------------------
  // GET /schedules/publications?programId
  // -------------------------------------------------------------------------

  async list(auth: AuthContext, q: PublicationListQuery): Promise<PublicationListResponse> {
    const grants = await this.authz.grantsFor(auth);
    const acc = await scheduleAccess(this.prisma, auth, grants);
    const program = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM programs WHERE id = ${q.programId}::uuid`;
    if (program.length === 0) throw new AppException('NOT_FOUND', { detail: NOT_FOUND_PROGRAM });
    if (!(acc.read.org || acc.read.programs.includes(q.programId))) {
      throw new AppException('FORBIDDEN', {
        detail: 'You cannot view this program’s publications.',
      });
    }
    const today = localDate(this.clock.now(), await this.timeZone(this.prisma));
    // Counts only what the reader may see: duties through the visibility predicate, slots of
    // organization-managed series only at organization scope (F3: no hidden-holder inference).
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        kind: 'MANUAL' | 'IMPACT_RESOLUTION' | 'DISCARD';
        program_id: string | null;
        range_start: Date | null;
        range_end: Date | null;
        warnings_acknowledged: string[];
        published_by_id: string;
        published_at: Date;
        item_count: number;
        visible: number;
      }[]
    >`
      SELECT p.id, p.kind::text AS kind, p.program_id, p.range_start, p.range_end,
             p.warnings_acknowledged, p.published_by_id, p.published_at, p.item_count,
             (SELECT count(*)::int FROM schedule_publication_items i
              LEFT JOIN shift_occurrences o ON i.subject_type = 'OCCURRENCE' AND o.id = i.subject_id
              LEFT JOIN assignments a ON a.id = o.assignment_id
              LEFT JOIN responsibility_slots s ON i.subject_type = 'SLOT' AND s.id = i.subject_id
              WHERE i.publication_id = p.id AND i.program_id = ${q.programId}::uuid
                AND CASE WHEN i.subject_type = 'OCCURRENCE'
                         THEN ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')}
                         ELSE (s.management = 'PROGRAM' OR ${acc.read.org}) END) AS visible
      FROM schedule_publications p
      WHERE p.program_id = ${q.programId}::uuid
         OR (p.program_id IS NULL AND EXISTS (
               SELECT 1 FROM schedule_publication_items i
               WHERE i.publication_id = p.id AND i.program_id = ${q.programId}::uuid))
      ORDER BY p.published_at DESC, p.id DESC
      LIMIT 200`;
    return {
      items: rows
        // Impact publications of other programs' items only are not listed. Review L3: below
        // organization scope, a publication whose items are all hidden from the reader is not
        // listed either (a one-item DISCARD would otherwise reveal a hidden duty's change).
        .filter(
          (r) =>
            (r.program_id !== null || r.visible > 0) &&
            (acc.read.org || r.visible > 0 || r.item_count === 0),
        )
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          programId: r.program_id,
          from: r.range_start ? fromDbDate(r.range_start) : null,
          to: r.range_end ? fromDbDate(r.range_end) : null,
          itemCount: r.visible,
          warningsAcknowledged: r.warnings_acknowledged,
          publishedById: r.published_by_id,
          publishedAt: r.published_at.toISOString(),
        })),
    };
  }

  // -------------------------------------------------------------------------
  // GET /schedules/publications/awaiting-other-publisher (R6.4)
  // -------------------------------------------------------------------------

  async awaiting(auth: AuthContext): Promise<AwaitingResponse> {
    const grants = await this.authz.grantsFor(auth);
    const pa = await this.publishAccess(this.prisma, auth, grants);
    if (!reaches(pa.publish)) {
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
    const now = this.clock.now();
    const today = localDate(now, await this.timeZone(this.prisma));
    const callerPersonId = await PublicationService.callerPerson(this.prisma, auth);
    const rows = await this.prisma.$queryRaw<PendingRow[]>`
      SELECT 'OCCURRENCE' AS subject_type, o.id, o.program_id, o.assignment_id, o.person_id,
             o.slot_id, o.succeeds_occurrence_id AS succeeds_id, s.series_key, o.local_date,
             o.local_start_time, o.local_end_time, o.label, o.status::text AS status, o.revision,
             o.published_revision, o.start_at, o.published_start_at, o.self_prepared,
             o.updated_at, true AS publishable, ARRAY[]::text[] AS changed_fields
      FROM shift_occurrences o
      JOIN assignments a ON a.id = o.assignment_id
      LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      WHERE o.self_prepared
        AND o.published_revision IS DISTINCT FROM o.revision
        AND NOT (o.published_revision IS NULL AND o.status = 'CANCELLED')
        AND o.person_id IS DISTINCT FROM ${callerPersonId}::uuid
        AND (${pa.publish.org} OR o.program_id = ANY(${[...pa.publish.programs]}::uuid[])
             OR ${pa.publish.anchor !== null})
        AND ${PublicationService.publishableDutySql(pa, today)}
      ORDER BY o.start_at, o.id
      LIMIT 500`;
    return awaitingResponseSchema.parse({
      items: rows.map((r) => ({
        ...itemView(r, r.slot_id ? `slot:${r.slot_id}` : `occurrence:${r.id}`, now),
        programId: r.program_id,
        preparedAt: r.updated_at.toISOString(),
        startsWithin72h: r.start_at.getTime() - now.getTime() <= HOURS_72,
      })),
    });
  }

  // -------------------------------------------------------------------------
  // POST /schedules/occurrences/:id/discard-change
  // -------------------------------------------------------------------------

  /**
   * Restores a published duty's working copy from its published revision (S10, SA17): a new
   * revision (reason `DISCARDED`) with the published values, and a `DISCARD` publication that
   * points the published revision at it. Employees see no change; history keeps the discarded
   * revisions. Slot duties change through the timetable (refused here). A started duty only as
   * the organization-scope exception with a reason (S24).
   */
  async discardChange(
    auth: AuthContext,
    id: string,
    input: DiscardChangeRequest,
  ): Promise<ShiftOccurrence> {
    return this.scheduling.withOccurrence(auth, id, async (ctx, o) => {
      if (o.version !== input.version) {
        throw new AccessRefusal(
          'CONFLICT',
          'The record was changed by someone else. Reload it and try again.',
        );
      }
      if (o.publishedRevision === null || o.publishedRevision === o.revision) {
        throw new AccessRefusal('CONFLICT', 'This duty has no pending change to discard.');
      }
      if (o.slotId !== null) {
        throw new AccessRefusal(
          'CONFLICT',
          'This duty belongs to a responsibility slot. Change its holders through the timetable.',
        );
      }
      const published = await ctx.tx.shiftOccurrenceRevision.findUnique({
        where: { occurrenceId_revision: { occurrenceId: o.id, revision: o.publishedRevision } },
      });
      if (!published) throw new AccessRefusal('CONFLICT', 'The published revision is missing.');
      const startedAt = published.startAt < o.startAt ? published.startAt : o.startAt;
      this.scheduling.assertStartedRule(ctx, startedAt, o.id, input.exception);
      const note = input.reason ? redactFreeText(input.reason).slice(0, 500) : null;
      const restored = await this.scheduling.reviseFromPublished(ctx, o, published, note);
      await writePublication(ctx.tx, {
        kind: 'DISCARD',
        programId: o.programId,
        from: null,
        to: null,
        occurrenceIds: [o.id],
        slotIds: [],
        actorUserId: auth.user.id,
      });
      await this.audit.record(
        {
          action: 'schedule.occurrence.change_discarded',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'shift_occurrence', id: o.id },
          ...(input.reason ? { reason: input.reason } : {}),
          details: {
            assignmentId: o.assignmentId,
            programId: o.programId,
            discardedRevision: o.revision,
            restoredFrom: published.revision,
            revision: restored.revision,
            exception: startedAt <= ctx.now,
            selfPrepared: ctx.self,
          },
        },
        ctx.tx,
      );
      const final = await ctx.tx.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } });
      return this.scheduling.workingView(final, ctx.now);
    });
  }
}
