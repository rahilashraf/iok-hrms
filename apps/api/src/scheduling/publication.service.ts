import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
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
  type PublicationWarning,
  publicationSchema,
  type PublishRequest,
  NO_UNDELIVERABLE,
  SCHEDULE_MAX_RANGE_DAYS,
  type ShiftOccurrence,
  type Undeliverable,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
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
  planNotices,
  type UndeliverableReason,
  refilterUndeliverable,
  undeliverableOf,
  undeliverableView,
} from '../notifications/notices.js';
import {
  changeOf,
  hasUnseenWarningSubject,
  involves,
  itemView,
  type PendingRow,
  planUnits,
  publicationWarnings,
  type Unit,
} from './publication-plan.js';
import { assessCoverageItems } from './coverage-substitute.js';
import {
  eligibilityOutcome,
  enforcementActive,
  evaluateDuties,
  findingsOf,
} from './eligibility.js';
import { publicationOverlapCheck } from './overlap-detection.js';
import { writePublication } from './publication-writer.js';
import { lockPresencePersons } from '../attendance-presence/presence-reconciliation.js';
import {
  materiallyChanged,
  occurrencesWithEvidence,
  publishedFacts,
  spansOf,
  workingFacts,
} from '../attendance/schedule-evidence.js';
import { type ScheduleAccess, scheduleAccess, scheduleVisibleSql } from './scheduling-access.js';
import { mapScheduleDatabaseErrors, SchedulingService } from './scheduling.service.js';
import { daysBetween } from './wall-time.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const HOURS_72 = 72 * 60 * 60 * 1000;
const NOT_FOUND_PROGRAM = 'No program with this ID.';

/**
 * Batch 3.6 (G7): what a preview shows and its token binds, apart from the scope (program and
 * range, bound separately) and `otherPublisherAvailable` (a configuration hint about OTHER
 * accounts, not part of the publication).
 */
type ReviewedState = Omit<
  PublicationPreview,
  'programId' | 'from' | 'to' | 'selfInvolved' | 'previewToken'
> & { selfInvolved: { count: number } };

/**
 * Deterministic JSON: object keys sorted, and every array sorted by its elements' canonical
 * text. The pending queries have no meaningful order, and no array in a preview carries
 * meaning in its order, so equal states give equal text.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).sort().join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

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
  /** Batch 3.6 (G7): the preview-token key (HKDF of the server secret, its own label). */
  private readonly tokenKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly scheduling: SchedulingService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    const secret = config.mfa.encryptionKeys[0];
    if (!secret) throw new Error('A server secret is required for publication preview tokens');
    this.tokenKey = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms publication preview token v1', 32),
    );
  }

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

  /**
   * SQL: the caller may publish the duty `o` of assignment `a` (frozen program, minors).
   *
   * Batch 4.5B-1 (PB8): the slot's WORKING management (`s.management`) is its post-publication
   * management here. Units are keyed by slot (`planUnits`), so a duty or coverage is published
   * only with its slot's pending change, if any; a slot without one has its working management
   * equal to its published revision's. The slot row's own `publishable` reads the same value.
   */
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
    return [
      ...slots,
      ...duties,
      ...(await this.pendingCoverage(reader, pa, programId, from, to, today)),
    ];
  }

  /**
   * Batch 3.4B: pending coverage requests (a never-published RELEASED one, or a published one
   * whose working revision moved on) and coverage (DRAFT = to be confirmed; a published one with
   * a pending release or supersession). PROPOSED and EXPLORING are never pending: they are never
   * published (R12). Each publishes in its duty's unit; the publisher must reach the duty and,
   * for coverage, the substitute's assignment too.
   */
  private async pendingCoverage(
    reader: Reader,
    pa: PublishAccess,
    programId: string,
    from: string,
    to: string,
    today: string,
  ): Promise<PendingRow[]> {
    const tz = await this.timeZone(reader);
    const requirements = await reader.$queryRaw<PendingRow[]>`
      SELECT 'COVERAGE_REQUIREMENT' AS subject_type, q.id, o.program_id,
             q.holder_assignment_id AS assignment_id, q.holder_person_id AS person_id,
             NULL::uuid AS other_person_id, q.occurrence_id AS parent_occurrence_id, o.slot_id,
             NULL::uuid AS succeeds_id, s.series_key, o.local_date,
             (q.start_at AT TIME ZONE ${tz})::time AS local_start_time,
             (q.end_at AT TIME ZONE ${tz})::time AS local_end_time, o.label,
             (CASE WHEN q.release_state = 'RELEASED' THEN 'PUBLISHED' ELSE 'CANCELLED' END) AS status,
             q.revision, q.published_revision, q.start_at, q.published_start_at, q.self_prepared,
             q.updated_at, ${PublicationService.publishableDutySql(pa, today)} AS publishable,
             ARRAY[]::text[] AS changed_fields
      FROM coverage_requirements q
      JOIN shift_occurrences o ON o.id = q.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      WHERE o.program_id = ${programId}::uuid
        AND o.local_date BETWEEN ${from}::date AND ${to}::date
        AND q.published_revision IS DISTINCT FROM q.revision
        AND NOT (q.published_revision IS NULL AND q.release_state <> 'RELEASED')`;
    const coverage = await reader.$queryRaw<PendingRow[]>`
      SELECT 'COVERAGE' AS subject_type, c.id, o.program_id,
             c.substitute_assignment_id AS assignment_id, c.substitute_person_id AS person_id,
             c.holder_person_id AS other_person_id, c.occurrence_id AS parent_occurrence_id,
             o.slot_id, NULL::uuid AS succeeds_id, s.series_key, o.local_date,
             (c.start_at AT TIME ZONE ${tz})::time AS local_start_time,
             (c.end_at AT TIME ZONE ${tz})::time AS local_end_time, o.label,
             (CASE c.status WHEN 'DRAFT' THEN 'DRAFT' WHEN 'CONFIRMED' THEN 'PUBLISHED'
                            ELSE 'CANCELLED' END) AS status,
             c.revision, c.published_revision, c.start_at,
             (CASE WHEN c.published_revision IS NULL THEN NULL ELSE c.start_at END) AS published_start_at,
             c.self_prepared, c.updated_at,
             (${PublicationService.publishableDutySql(pa, today)}
              AND ${assignmentCoveredSql(pa.publish, 'sa', today)}
              AND ${minorOkSql(pa.acc.minors, Prisma.raw('sa.person_id'), today)}) AS publishable,
             ARRAY[]::text[] AS changed_fields
      FROM coverage_assignments c
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      JOIN assignments sa ON sa.id = c.substitute_assignment_id
      LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      WHERE o.program_id = ${programId}::uuid
        AND o.local_date BETWEEN ${from}::date AND ${to}::date
        AND (c.status = 'DRAFT'
             OR (c.published_revision IS NOT NULL AND c.published_revision <> c.revision))`;
    return [...requirements, ...coverage];
  }

  /**
   * Batch 3.4B: the coverage checks of a publication (R12.2, S12–S14, S35 for substitutes, I5
   * published, I7): problems that block it and warnings to acknowledge. Every check is fresh;
   * nothing decided when coverage was drafted or staged is reused.
   */
  private static async coverageGate(
    reader: Reader,
    members: readonly PendingRow[],
    duties: readonly string[],
    active: boolean,
  ): Promise<{ problems: PublicationProblem[]; warnings: Map<string, string[]> }> {
    const problems: PublicationProblem[] = [];
    const warnings = new Map<string, string[]>();
    const reqIds = members
      .filter((m) => m.subject_type === 'COVERAGE_REQUIREMENT')
      .map((m) => m.id);
    const covIds = members.filter((m) => m.subject_type === 'COVERAGE').map((m) => m.id);
    const confirming = members
      .filter((m) => m.subject_type === 'COVERAGE' && m.status === 'DRAFT')
      .map((m) => m.id);
    if (confirming.length === 0) return { problems, warnings };
    // R12.2: confirmation needs its request RELEASED in this publication or earlier.
    const notReleased = await reader.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM coverage_assignments c JOIN coverage_requirements q ON q.id = c.requirement_id
      WHERE c.id = ANY(${confirming}::uuid[])
        AND NOT (CASE WHEN q.id = ANY(${reqIds}::uuid[]) THEN q.release_state = 'RELEASED'
                      ELSE q.published_release_state IS NOT DISTINCT FROM 'RELEASED' END)
      ORDER BY c.id`;
    for (const r of notReleased) {
      problems.push({
        code: 'COVERAGE_REQUIREMENT_NOT_RELEASED',
        subjectType: 'COVERAGE',
        subjectId: r.id,
      });
    }
    // I5 (published): the substitute assignment's own duties and other confirmed coverage, as
    // they would be published.
    const busy = await reader.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM coverage_assignments c
      WHERE c.id = ANY(${confirming}::uuid[])
        AND (EXISTS (
               SELECT 1 FROM shift_occurrences y WHERE y.assignment_id = c.substitute_assignment_id
                 AND CASE WHEN y.id = ANY(${[...duties]}::uuid[])
                          THEN y.status <> 'CANCELLED'
                               AND tstzrange(y.start_at, y.end_at, '[)') && tstzrange(c.start_at, c.end_at, '[)')
                          ELSE y.published_live
                               AND tstzrange(y.published_start_at, y.published_end_at, '[)') && tstzrange(c.start_at, c.end_at, '[)') END)
          OR EXISTS (
               SELECT 1 FROM coverage_assignments z
               WHERE z.substitute_assignment_id = c.substitute_assignment_id AND z.id <> c.id
                 AND tstzrange(z.start_at, z.end_at, '[)') && tstzrange(c.start_at, c.end_at, '[)')
                 AND CASE WHEN z.id = ANY(${covIds}::uuid[]) THEN z.status IN ('DRAFT', 'CONFIRMED')
                          ELSE z.published_status = 'CONFIRMED' END))
      ORDER BY c.id`;
    for (const r of busy) {
      problems.push({ code: 'PUBLISHED_OVERLAP', subjectType: 'COVERAGE', subjectId: r.id });
    }
    // S12–S14 and S35 for substitutes: re-evaluated now, under the Person locks.
    const assessed = await assessCoverageItems(reader, confirming, active);
    // Review L6: fail closed — a coverage that could not be assessed is never confirmed.
    for (const id of confirming) {
      if (!assessed.some((a) => a.coverageId === id)) {
        problems.push({ code: 'NOT_ELIGIBLE_SUBSTITUTE', subjectType: 'COVERAGE', subjectId: id });
      }
    }
    for (const a of assessed) {
      const structural = a.assessment.refusals.filter(
        (r) => r !== 'SAFEGUARDING_REQUIREMENT_UNMET' && r !== 'REQUIREMENT_UNCLASSIFIED',
      );
      if (structural.length > 0) {
        problems.push({
          code: 'NOT_ELIGIBLE_SUBSTITUTE',
          subjectType: 'COVERAGE',
          subjectId: a.coverageId,
        });
      }
      for (const req of a.assessment.evaluation?.requirements ?? []) {
        if (!active || req.state === 'MET' || req.state === 'EXPIRING_SOON') continue;
        if (req.enforcement === 'BLOCKING' || req.enforcement === 'UNCLASSIFIED') {
          problems.push({
            code:
              req.enforcement === 'BLOCKING'
                ? 'SAFEGUARDING_REQUIREMENT_UNMET'
                : 'REQUIREMENT_UNCLASSIFIED',
            subjectType: 'COVERAGE',
            subjectId: a.coverageId,
            requirementId: req.requirementId,
          });
        }
      }
      for (const w of a.assessment.warnings) {
        warnings.set(w, [...(warnings.get(w) ?? []), a.coverageId]);
      }
    }
    return { problems, warnings };
  }

  /** Merges coverage warnings into the publication warnings (same codes share one entry). */
  private static mergeWarnings(into: PublicationWarning[], extra: Map<string, string[]>): void {
    for (const [code, ids] of extra) {
      const existing = into.find((w) => w.code === code);
      if (existing) {
        into.splice(into.indexOf(existing), 1, {
          code: existing.code,
          subjectIds: [...existing.subjectIds, ...ids].sort(),
        });
      } else {
        into.push({ code: code as PublicationWarning['code'], subjectIds: [...ids].sort() });
      }
    }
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

  /** Batch 3.5 (R5.2, P35-9): see `undeliverableView`. */
  private undeliverableView(
    reader: Reader,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    today: string,
    reasons: ReadonlyMap<string, UndeliverableReason>,
  ): Promise<Undeliverable> {
    return undeliverableView(this.authz, reader, auth, grants, today, reasons);
  }

  /**
   * Batch 3.5 (P35-10): the recipients a set of pending items WILL notify, with the writer's
   * own change rule (`changeOf` equals what `writePublication` records for each subject).
   */
  private static async plannedReasons(
    reader: Reader,
    members: readonly PendingRow[],
  ): Promise<Map<string, UndeliverableReason>> {
    const notices = await planNotices(
      reader,
      members.map((m) => ({ subjectType: m.subject_type, subjectId: m.id, change: changeOf(m) })),
    );
    return undeliverableOf(
      reader,
      notices.map((n) => n.recipientPersonId),
    );
  }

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
      const reviewed = await this.assess(
        this.prisma,
        auth,
        grants,
        rows,
        callerPersonId,
        now,
        today,
      );
      return {
        programId: q.programId,
        from: q.from,
        to: q.to,
        ...reviewed,
        selfInvolved: {
          count: reviewed.selfInvolved.count,
          otherPublisherAvailable:
            reviewed.selfInvolved.count === 0
              ? true
              : await this.otherPublisherAvailable(this.prisma, auth, q.programId, callerPersonId),
        },
        previewToken: this.previewToken(auth, q, reviewed),
      };
    });
  }

  /**
   * Everything a publication preview shows about a pending set (the whole authorized set, every
   * unit): the items, the blocking problems, the warnings, the eligibility findings and the
   * undeliverable recipients. Computed by the preview, and again by the publication under its
   * locks (G7): the two must be identical for the publication to proceed.
   */
  private async assess(
    reader: Reader,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    rows: PendingRow[],
    callerPersonId: string | null,
    now: Date,
    today: string,
  ): Promise<ReviewedState> {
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
        if (m.subject_type !== 'SLOT' && involves(m, callerPersonId)) {
          selfCount += 1;
          blocking.push({ code: 'SELF_INVOLVED', subjectType: m.subject_type, subjectId: m.id });
        }
      }
    }
    const allDuties = all.filter((m) => m.subject_type === 'OCCURRENCE').map((m) => m.id);
    for (const id of await PublicationService.overlaps(reader, allDuties)) {
      blocking.push({ code: 'PUBLISHED_OVERLAP', subjectType: 'OCCURRENCE', subjectId: id });
    }
    // Batch 3.3 (S9): overlaps with the Person's other assignments after publishing everything.
    // Batch 3.4B: coverage takes part (the substitutes' coverage is their busy time, I7).
    const allCoverage = all.filter((m) => m.subject_type === 'COVERAGE').map((m) => m.id);
    const confirmingCoverage = all
      .filter((m) => m.subject_type === 'COVERAGE' && m.status === 'DRAFT')
      .map((m) => m.id);
    // Batch 4.5B-1 (PB8): against the post-publication slot management (the published slots'
    // working management; every other slot's published one).
    const allSlots = all.filter((m) => m.subject_type === 'SLOT').map((m) => m.id);
    const overlap = await publicationOverlapCheck(
      reader,
      [...allDuties, ...allCoverage],
      [...allDuties, ...confirmingCoverage],
      { includeCoverage: true, slots: allSlots },
    );
    for (const id of overlap.unauthorized) {
      blocking.push({
        code: 'OVERLAP_UNAUTHORIZED',
        subjectType: allCoverage.includes(id) ? 'COVERAGE' : 'OCCURRENCE',
        subjectId: id,
      });
    }
    for (const id of overlap.unauthorizedSlots) {
      blocking.push({ code: 'OVERLAP_UNAUTHORIZED', subjectType: 'SLOT', subjectId: id });
    }
    const warnings = publicationWarnings(all, now);
    if (overlap.differentLocations.length > 0) {
      warnings.push({
        code: 'OVERLAP_DIFFERENT_LOCATIONS',
        subjectIds: overlap.differentLocations,
      });
    }
    // Batch 3.4A (S35, R11.4): the holders' eligibility, displayed before activation.
    const active = await enforcementActive(reader);
    const evaluated = await evaluateDuties(
      reader,
      all
        .filter((m) => m.subject_type === 'OCCURRENCE' && m.status !== 'CANCELLED')
        .map((m) => m.id),
    );
    const eligibility = eligibilityOutcome(evaluated, active);
    blocking.push(...eligibility.problems);
    warnings.push(...eligibility.warnings);
    const coverageGate = await PublicationService.coverageGate(reader, all, allDuties, active);
    blocking.push(...coverageGate.problems);
    PublicationService.mergeWarnings(warnings, coverageGate.warnings);
    // Batch 4.5B-1 (P4-D20 B, Q8): material changes to duties with attendance evidence.
    const attendance = await PublicationService.attendanceWarning(reader, all);
    if (attendance) warnings.push(attendance);
    // Batch 3.5 (R5.2): who would not see the in-app notice (warning, not a block).
    const undeliverable = await this.undeliverableView(
      reader,
      auth,
      grants,
      today,
      await PublicationService.plannedReasons(reader, all),
    );
    if (undeliverable.count > 0) {
      warnings.push({
        code: 'UNDELIVERABLE_RECIPIENTS',
        subjectIds: undeliverable.people.map((p) => p.personId),
      });
    }
    return {
      added,
      changed,
      cancelled,
      blocking,
      warnings,
      selfInvolved: { count: selfCount },
      eligibilityEnforcement: active ? 'ACTIVE' : 'NOT_ACTIVE',
      eligibility: evaluated.flatMap((d) => findingsOf(d)),
      undeliverable,
    };
  }

  /**
   * Batch 3.6 (G7): the preview token. HMAC-SHA-256 (a key derived from the server secret) of
   * the caller, the program and range and the canonical reviewed state. Opaque: it carries no
   * readable state, and without the key nobody can test a guess against it.
   */
  private previewToken(
    auth: AuthContext,
    scope: { programId: string; from: string; to: string },
    reviewed: ReviewedState,
  ): string {
    const mac = (state: ReviewedState) =>
      createHmac('sha256', this.tokenKey)
        .update(
          canonicalJson({
            v: 1,
            user: auth.user.id,
            programId: scope.programId,
            from: scope.from,
            to: scope.to,
            reviewed: state,
          }),
        )
        .digest('base64url');
    // Batch 4.5B-1 (Q6, W2): `pp2.<whole state>.<state without the attendance warning>`. Only the
    // whole-state MAC (the full token) authorizes a publication; the second only classifies a
    // mismatch caused solely by new attendance evidence (WARNINGS_UNACKNOWLEDGED, never a pass).
    const base = {
      ...reviewed,
      warnings: reviewed.warnings.filter((w) => w.code !== 'ATTENDANCE_EVIDENCE_AFFECTED'),
    };
    return `pp2.${mac(reviewed)}.${mac(base)}`;
  }

  /**
   * Batch 4.5B-1 (P4-D20 option B; OPEN-DECISIONS §0j Q6–Q8): `ATTENDANCE_EVIDENCE_AFFECTED`.
   * Its subjects are the touched occurrences whose material published facts this publication
   * would change (times, liveness, holder, location, slot management, releases, confirmed
   * coverage; never a label or revision alone) and that already have attendance evidence for
   * an old or new holder or substitute. Occurrence ids only: no Person, time or name.
   */
  private static async attendanceWarning(
    reader: Reader,
    rows: readonly PendingRow[],
  ): Promise<PublicationWarning | null> {
    const occurrenceIds = [
      ...new Set(
        rows.flatMap((m) =>
          m.subject_type === 'OCCURRENCE'
            ? [m.id]
            : m.subject_type !== 'SLOT' && m.parent_occurrence_id
              ? [m.parent_occurrence_id]
              : [],
        ),
      ),
    ].sort();
    if (occurrenceIds.length === 0) return null;
    const before = await publishedFacts(reader, occurrenceIds);
    const after = await workingFacts(reader, occurrenceIds);
    const changed = materiallyChanged(before, after);
    if (changed.length === 0) return null;
    const subjectIds = await occurrencesWithEvidence(
      reader,
      changed,
      spansOf(changed, before, after),
    );
    return subjectIds.length > 0 ? { code: 'ATTENDANCE_EVIDENCE_AFFECTED', subjectIds } : null;
  }

  /**
   * G7 re-review L1: refuse (`409 PUBLICATION_PREVIEW_STALE`, rolled back) when a warning
   * subject was not in the reviewed preview under the same code.
   */
  private static assertWarningsReviewed(
    current: readonly PublicationWarning[],
    reviewed: readonly PublicationWarning[],
    input: PublishRequest,
  ): void {
    if (!hasUnseenWarningSubject(current, reviewed)) return;
    // Re-review I-b: a narrowed selection can create a warning that no preview of the whole
    // range shows; reviewing again cannot help, so say what can.
    const narrowed = input.occurrenceIds !== undefined || input.excludeSelfInvolved === true;
    throw new AccessRefusal(
      'PUBLICATION_PREVIEW_STALE',
      narrowed
        ? 'Publishing only the selected changes would raise a warning that the preview of the whole range does not show. Nothing was published; publish the whole set, or ask another publisher.'
        : 'A warning applies to something the preview you reviewed did not show. Nothing was published; review the preview again.',
      {
        action: 'schedule.publication.preview_stale',
        subject: { type: 'program', id: input.programId },
        details: { from: input.from, to: input.to, warningsUnseen: true },
      },
    );
  }

  private static sameToken(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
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
            // Bodies stored before Batch 3.4A carry no enforcement state (it was NOT_ACTIVE);
            // before Batch 3.5, no undeliverable list (no notifications existed).
            (stored) =>
              publicationSchema.parse({
                eligibilityEnforcement: 'NOT_ACTIVE',
                undeliverable: NO_UNDELIVERABLE,
                ...(stored as Record<string, unknown>),
              }),
            async () => {
              const full = await this.publishLocked(tx, auth, pa, input, grants);
              return { status: 201, body: { ...full, items: [] } };
            },
          );
          // Security review L2: a replayed list is re-filtered for the caller's current access.
          const body = result.replayed
            ? {
                ...result.body,
                undeliverable: await refilterUndeliverable(
                  tx,
                  {
                    userId: auth.user.id,
                    grants,
                    today: localDate(this.clock.now(), await this.timeZone(tx)),
                    withReason: await this.authz.grantsCover(
                      grants,
                      auth,
                      'users.read',
                      ORGANIZATION_TARGET,
                    ),
                  },
                  result.body.undeliverable,
                ),
              }
            : result.body;
          return { ...result, body: await PublicationService.withItems(tx, body) };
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
    grants: readonly EffectiveGrant[],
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
        ...new Set(
          rows
            .flatMap((r) => [r.person_id, r.other_person_id ?? null])
            .filter((p): p is string => p !== null),
        ),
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
    // Batch 4.4 (review F1): Persons with live presence confirmations of what is published here
    // (for example the substitute of unchanged published coverage) are locked now, with the other
    // Persons and before slots and duties, so the publication hook never locks a Person late.
    await PublicationService.lockPersonIds(
      tx,
      (
        await lockPresencePersons(tx, {
          occurrenceIds: dutyIds,
          requirementIds: rows
            .filter((r) => r.subject_type === 'COVERAGE_REQUIREMENT')
            .map((r) => r.id),
          coverageIds: rows.filter((r) => r.subject_type === 'COVERAGE').map((r) => r.id),
        })
      ).filter((p) => !locked.has(p)),
      locked,
    );
    if (slotIds.length > 0) {
      await tx.$queryRaw`SELECT id FROM responsibility_slots WHERE id = ANY(${slotIds}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    if (dutyIds.length > 0) {
      await tx.$queryRaw`SELECT id FROM shift_occurrences WHERE id = ANY(${dutyIds}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    // Batch 3.4B: then the requests and coverage (each ascending), the coverage lock order.
    const reqLock = rows
      .filter((r) => r.subject_type === 'COVERAGE_REQUIREMENT')
      .map((r) => r.id)
      .sort();
    const covLock = rows
      .filter((r) => r.subject_type === 'COVERAGE')
      .map((r) => r.id)
      .sort();
    if (reqLock.length > 0) {
      await tx.$queryRaw`SELECT id FROM coverage_requirements WHERE id = ANY(${reqLock}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    if (covLock.length > 0) {
      await tx.$queryRaw`SELECT id FROM coverage_assignments WHERE id = ANY(${covLock}::uuid[]) ORDER BY id FOR UPDATE`;
    }
    // Recompute under the locks (a change that committed while we waited is included or
    // excluded exactly as its final state says).
    rows = await this.pending(tx, pa, input.programId, input.from, input.to, today);
    // Batch 3.6 (G7): the publication must be the one the publisher reviewed. Recompute the
    // preview of the whole authorized set here, under the locks, and compare its token: any
    // difference (an item added, removed or revised, a problem or warning appearing or going)
    // refuses the publication as a whole. Nothing is regenerated for the caller.
    const reviewed = await this.assess(tx, auth, grants, rows, callerPersonId, now, today);
    const current = this.previewToken(auth, input, reviewed);
    if (!PublicationService.sameToken(current, input.previewToken)) {
      // Batch 4.5B-1 (Q6, W2): when everything the publisher reviewed is unchanged except the
      // ATTENDANCE_EVIDENCE_AFFECTED subjects (attendance evidence was recorded meanwhile), the
      // acknowledgement is no longer sufficient: 409 WARNINGS_UNACKNOWLEDGED with the warning as
      // it stands now. Every other difference stays PUBLICATION_PREVIEW_STALE. Neither publishes.
      const evidence = reviewed.warnings.find((w) => w.code === 'ATTENDANCE_EVIDENCE_AFFECTED');
      if (
        evidence &&
        PublicationService.sameToken(
          current.split('.')[2] ?? '',
          input.previewToken.split('.')[2] ?? '',
        ) &&
        input.previewToken.startsWith('pp2.')
      ) {
        throw new AccessRefusal(
          'WARNINGS_UNACKNOWLEDGED',
          'Attendance was recorded for a duty in this publication after the preview. Nothing was published; review the preview again and acknowledge the warning.',
          {
            action: 'schedule.publication.attendance_evidence_unacknowledged',
            subject: { type: 'program', id: input.programId },
            details: { from: input.from, to: input.to, count: evidence.subjectIds.length },
          },
          { schedule: { publicationWarnings: [evidence] } },
        );
      }
      throw new AccessRefusal(
        'PUBLICATION_PREVIEW_STALE',
        'The pending changes, problems or warnings are no longer those of the preview you reviewed. Nothing was published; review the preview again.',
        {
          action: 'schedule.publication.preview_stale',
          subject: { type: 'program', id: input.programId },
          details: { from: input.from, to: input.to },
        },
      );
    }
    const plan = planUnits(rows, callerPersonId);

    // Select the units: all, or those containing the named duties.
    const problems: PublicationProblem[] = [];
    let units = plan.units;
    if (input.occurrenceIds) {
      const unitOf = new Map<string, Unit>();
      for (const u of plan.units) {
        for (const m of u.members) {
          if (m.subject_type === 'OCCURRENCE') unitOf.set(m.id, u);
          // Batch 3.4B: naming a duty publishes its pending coverage even if the duty itself
          // has no pending change.
          if (m.parent_occurrence_id && !unitOf.has(m.parent_occurrence_id)) {
            unitOf.set(m.parent_occurrence_id, u);
          }
        }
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
        if (m.subject_type !== 'SLOT' && involves(m, callerPersonId)) {
          problems.push({ code: 'SELF_INVOLVED', subjectType: m.subject_type, subjectId: m.id });
        }
      }
    }
    const members = units.flatMap((u) => u.members);
    // M1 backstop: every published duty's Person is locked; otherwise retry (nothing written).
    // Batch 3.4B: also both Persons of every coverage item.
    if (
      members.some(
        (m) =>
          (m.person_id !== null && !locked.has(m.person_id)) ||
          (typeof m.other_person_id === 'string' && !locked.has(m.other_person_id)),
      )
    ) {
      throw new AccessRefusal(
        'CONFLICT',
        'The schedule changed while publishing. Nothing was published; publish again.',
      );
    }
    const duties = members.filter((m) => m.subject_type === 'OCCURRENCE').map((m) => m.id);
    const slots = members.filter((m) => m.subject_type === 'SLOT').map((m) => m.id);
    const requirementIds = members
      .filter((m) => m.subject_type === 'COVERAGE_REQUIREMENT')
      .map((m) => m.id);
    const coverageIds = members.filter((m) => m.subject_type === 'COVERAGE').map((m) => m.id);
    const confirming = members
      .filter((m) => m.subject_type === 'COVERAGE' && m.status === 'DRAFT')
      .map((m) => m.id);
    await PublicationService.lockAsPlanned(tx, members);
    for (const id of await PublicationService.overlaps(tx, duties)) {
      problems.push({ code: 'PUBLISHED_OVERLAP', subjectType: 'OCCURRENCE', subjectId: id });
    }
    // Batch 3.3 (S9, S10): an overlap with another assignment of the same Person is published
    // only under a valid authorization, re-evaluated here under the Person locks (which also
    // serialize approval and revocation). The other side is never disclosed. Batch 3.4B: the
    // substitutes' coverage takes part as their busy time (I7, Q3).
    // Batch 4.5B-1 (PB8): the slots published here bring their working management into force,
    // so their already published duties and coverage are checked as well. Their Persons are in
    // the superset lock (every holder and substitute of a pending slot's duties); a Person not
    // locked is refused for a retry like the M1 backstop above, never locked late (R1).
    if (slots.length > 0) {
      const slotPersons = await tx.$queryRaw<{ p: string }[]>`
        SELECT DISTINCT x.p FROM shift_occurrences o
        CROSS JOIN LATERAL (
          SELECT o.person_id
          UNION SELECT c.substitute_person_id FROM coverage_assignments c WHERE c.occurrence_id = o.id
        ) AS x(p)
        WHERE o.slot_id = ANY(${slots}::uuid[])`;
      if (slotPersons.some((r) => !locked.has(r.p))) {
        throw new AccessRefusal(
          'CONFLICT',
          'The schedule changed while publishing. Nothing was published; publish again.',
        );
      }
    }
    const overlap = await publicationOverlapCheck(
      tx,
      [...duties, ...coverageIds],
      [...duties, ...confirming],
      { includeCoverage: true, slots },
    );
    for (const id of overlap.unauthorized) {
      problems.push({
        code: 'OVERLAP_UNAUTHORIZED',
        subjectType: coverageIds.includes(id) ? 'COVERAGE' : 'OCCURRENCE',
        subjectId: id,
      });
    }
    for (const id of overlap.unauthorizedSlots) {
      problems.push({ code: 'OVERLAP_UNAUTHORIZED', subjectType: 'SLOT', subjectId: id });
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
    const coverageGate = await PublicationService.coverageGate(
      tx,
      members,
      duties,
      await enforcementActive(tx),
    );
    problems.push(...coverageGate.problems);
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
    PublicationService.mergeWarnings(warnings, coverageGate.warnings);
    // Batch 4.5B-1 (Q8): recomputed under the Person locks (every holder and substitute of a
    // touched duty is held, so no evidence of theirs can appear before this commits).
    const attendanceWarned = await PublicationService.attendanceWarning(tx, members);
    if (attendanceWarned) warnings.push(attendanceWarned);
    // Batch 3.5 (R5.2, P35-10): recipients without a usable account, re-derived here under the
    // locks (a stale preview cannot bypass it) and checked again on the written items below.
    const plannedUndeliverable = await this.undeliverableView(
      tx,
      auth,
      grants,
      today,
      await PublicationService.plannedReasons(tx, members),
    );
    if (plannedUndeliverable.count > 0) {
      warnings.push({
        code: 'UNDELIVERABLE_RECIPIENTS',
        subjectIds: plannedUndeliverable.people.map((p) => p.personId),
      });
    }
    const eligibilityWarned = eligibility.warnings.length > 0 || coverageGate.warnings.size > 0;
    const acknowledged = new Set(input.acknowledgeWarnings ?? []);
    // G7 re-review L1: an acknowledgement covers only what the publisher was shown. Every
    // warning subject recomputed for the published members must be one the reviewed preview
    // listed under the same code (a narrowed publication can otherwise produce a new subject,
    // and an advisory requirement committed after the token check could add one).
    PublicationService.assertWarningsReviewed(warnings, reviewed.warnings, input);
    const missing = warnings.filter((w) => !acknowledged.has(w.code));
    // Security review M1 (R3.2): acknowledging an eligibility warning needs a reason (Batch
    // 3.4B: also the substitutes' warnings, POSITION_DIFFERENT included, P34A-16).
    if (missing.length === 0 && eligibilityWarned && !input.eligibilityAcknowledgementReason) {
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
        {
          schedule: {
            publicationWarnings: missing,
            ...(plannedUndeliverable.count > 0 ? { undeliverable: plannedUndeliverable } : {}),
          },
        },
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
        eligibilityWarned && input.eligibilityAcknowledgementReason
          ? redactFreeText(input.eligibilityAcknowledgementReason).slice(0, 500)
          : null,
      occurrenceIds: duties,
      slotIds: slots,
      requirementIds,
      coverageIds,
      actorUserId: auth.user.id,
    });
    // Batch 3.5 (P35-10): the notices actually written decide; an unacknowledged undeliverable
    // recipient rolls the whole publication back (nothing published, nothing notified).
    const undeliverable = await this.undeliverableView(
      tx,
      auth,
      grants,
      today,
      written.undeliverable,
    );
    if (undeliverable.count > 0) {
      PublicationService.assertWarningsReviewed(
        [
          {
            code: 'UNDELIVERABLE_RECIPIENTS',
            subjectIds: undeliverable.people.map((p) => p.personId),
          },
        ],
        reviewed.warnings,
        input,
      );
    }
    if (undeliverable.count > 0 && !acknowledged.has('UNDELIVERABLE_RECIPIENTS')) {
      throw new AccessRefusal(
        'WARNINGS_UNACKNOWLEDGED',
        'Acknowledge the listed warnings (acknowledgeWarnings) and publish again. Nothing was published.',
        undefined,
        {
          schedule: {
            publicationWarnings: [
              {
                code: 'UNDELIVERABLE_RECIPIENTS',
                subjectIds: undeliverable.people.map((p) => p.personId),
              },
            ],
            undeliverable,
          },
        },
      );
    }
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
          coverageRequests: requirementIds.length,
          coverage: coverageIds.length,
          coverageConfirmed: confirming.length,
          // Batch 3.5: counts only (never names or account states).
          notifications: written.notices.length,
          undeliverableRecipients: written.undeliverable.size,
        },
        ...(eligibilityWarned && input.eligibilityAcknowledgementReason
          ? // Batch 3.4B review M2: redacted like the snapshot copy.
            { reason: redactFreeText(input.eligibilityAcknowledgementReason).slice(0, 500) }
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
      undeliverable,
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
        +
        (SELECT count(*) FROM coverage_requirements q
         JOIN shift_occurrences o ON o.id = q.occurrence_id JOIN assignments a ON a.id = o.assignment_id
         WHERE o.program_id = ${programId}::uuid
           AND o.local_date BETWEEN ${from}::date AND ${to}::date
           AND q.published_revision IS DISTINCT FROM q.revision
           AND NOT (q.published_revision IS NULL AND q.release_state <> 'RELEASED')
           AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')})
        +
        (SELECT count(*) FROM coverage_assignments c
         JOIN shift_occurrences o ON o.id = c.occurrence_id JOIN assignments a ON a.id = o.assignment_id
         WHERE o.program_id = ${programId}::uuid
           AND o.local_date BETWEEN ${from}::date AND ${to}::date
           AND (c.status = 'DRAFT'
                OR (c.published_revision IS NOT NULL AND c.published_revision <> c.revision))
           AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')})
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
      table:
        | 'shift_occurrences'
        | 'responsibility_slots'
        | 'coverage_requirements'
        | 'coverage_assignments',
      rows: PendingRow[],
    ) => {
      if (rows.length === 0) return;
      const ids = rows.map((r) => r.id).sort();
      const current =
        table === 'shift_occurrences'
          ? await tx.$queryRaw<{ id: string; revision: number }[]>`
              SELECT id, revision FROM shift_occurrences WHERE id = ANY(${ids}::uuid[])
              ORDER BY id FOR UPDATE`
          : table === 'responsibility_slots'
            ? await tx.$queryRaw<{ id: string; revision: number }[]>`
                SELECT id, revision FROM responsibility_slots WHERE id = ANY(${ids}::uuid[])
                ORDER BY id FOR UPDATE`
            : table === 'coverage_requirements'
              ? await tx.$queryRaw<{ id: string; revision: number }[]>`
                  SELECT id, revision FROM coverage_requirements WHERE id = ANY(${ids}::uuid[])
                  ORDER BY id FOR UPDATE`
              : await tx.$queryRaw<{ id: string; revision: number }[]>`
                  SELECT id, revision FROM coverage_assignments WHERE id = ANY(${ids}::uuid[])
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
    await check(
      'coverage_requirements',
      members.filter((m) => m.subject_type === 'COVERAGE_REQUIREMENT'),
    );
    await check(
      'coverage_assignments',
      members.filter((m) => m.subject_type === 'COVERAGE'),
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
          AND o.published_revision IS DISTINCT FROM o.revision
        UNION
        SELECT q.holder_person_id FROM coverage_requirements q
        JOIN shift_occurrences o ON o.id = q.occurrence_id
        WHERE o.program_id = ${programId}::uuid
          AND o.local_date BETWEEN ${from}::date AND ${to}::date
          AND q.published_revision IS DISTINCT FROM q.revision
        UNION
        SELECT p FROM coverage_assignments c
        JOIN shift_occurrences o ON o.id = c.occurrence_id
        CROSS JOIN LATERAL (VALUES (c.holder_person_id), (c.substitute_person_id)) AS x(p)
        WHERE o.program_id = ${programId}::uuid
          AND o.local_date BETWEEN ${from}::date AND ${to}::date
          AND (c.status = 'DRAFT' OR c.published_revision IS DISTINCT FROM c.revision)
        -- Batch 4.4 (re-review R1): Persons with live presence confirmations of what may be
        -- published, in the same ascending lock (the substitute of unchanged published coverage).
        UNION
        SELECT p.person_id FROM presence_confirmations p
        JOIN shift_occurrences o ON o.id = p.occurrence_id
        WHERE p.status IN ('CONFIRMED', 'FLAGGED') AND o.program_id = ${programId}::uuid
          AND o.local_date BETWEEN ${from}::date AND ${to}::date
          AND (o.published_revision IS DISTINCT FROM o.revision
               OR EXISTS (SELECT 1 FROM coverage_requirements q WHERE q.occurrence_id = o.id
                          AND q.published_revision IS DISTINCT FROM q.revision)
               OR EXISTS (SELECT 1 FROM coverage_assignments c WHERE c.occurrence_id = o.id
                          AND (c.status = 'DRAFT' OR c.published_revision IS DISTINCT FROM c.revision)))
        -- Batch 4.5B-1 (Q1, superset): every holder and substitute of a touched occurrence,
        -- whether or not attendance evidence exists yet (the substitute of unchanged published
        -- coverage of a re-timed duty, the published holder of a duty whose coverage changes), so
        -- the attendance hook never locks a Person late and the evidence it reads cannot change.
        UNION
        SELECT p FROM shift_occurrences o
        CROSS JOIN LATERAL (
          SELECT o.person_id
          UNION SELECT c.substitute_person_id FROM coverage_assignments c WHERE c.occurrence_id = o.id
        ) AS x(p)
        WHERE o.program_id = ${programId}::uuid
          AND o.local_date BETWEEN ${from}::date AND ${to}::date
          AND (o.published_revision IS DISTINCT FROM o.revision
               OR EXISTS (SELECT 1 FROM responsibility_slots s WHERE s.id = o.slot_id
                          AND s.published_revision IS DISTINCT FROM s.revision)
               OR EXISTS (SELECT 1 FROM coverage_requirements q WHERE q.occurrence_id = o.id
                          AND q.published_revision IS DISTINCT FROM q.revision)
               OR EXISTS (SELECT 1 FROM coverage_assignments c WHERE c.occurrence_id = o.id
                          AND (c.status = 'DRAFT' OR c.published_revision IS DISTINCT FROM c.revision))))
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
              LEFT JOIN coverage_requirements cq
                ON i.subject_type = 'COVERAGE_REQUIREMENT' AND cq.id = i.subject_id
              LEFT JOIN coverage_assignments ca ON i.subject_type = 'COVERAGE' AND ca.id = i.subject_id
              LEFT JOIN shift_occurrences o ON o.id = (CASE i.subject_type
                WHEN 'OCCURRENCE' THEN i.subject_id WHEN 'COVERAGE_REQUIREMENT' THEN cq.occurrence_id
                WHEN 'COVERAGE' THEN ca.occurrence_id END)
              LEFT JOIN assignments a ON a.id = o.assignment_id
              LEFT JOIN responsibility_slots s ON i.subject_type = 'SLOT' AND s.id = i.subject_id
              WHERE i.publication_id = p.id AND i.program_id = ${q.programId}::uuid
                AND CASE WHEN i.subject_type = 'SLOT'
                         THEN (s.management = 'PROGRAM' OR ${acc.read.org})
                         ELSE ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} END) AS visible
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
    // Batch 3.4B (R6.4): coverage prepared by an involved person (holder or substitute) waits
    // for a publisher who is neither; never the caller's own.
    const tz = await this.timeZone(this.prisma);
    const coverage = await this.prisma.$queryRaw<PendingRow[]>`
      SELECT 'COVERAGE' AS subject_type, c.id, o.program_id,
             c.substitute_assignment_id AS assignment_id, c.substitute_person_id AS person_id,
             c.holder_person_id AS other_person_id, c.occurrence_id AS parent_occurrence_id,
             o.slot_id, NULL::uuid AS succeeds_id, s.series_key, o.local_date,
             (c.start_at AT TIME ZONE ${tz})::time AS local_start_time,
             (c.end_at AT TIME ZONE ${tz})::time AS local_end_time, o.label,
             'DRAFT' AS status, c.revision, c.published_revision, c.start_at,
             NULL::timestamptz AS published_start_at, c.self_prepared, c.updated_at,
             true AS publishable, ARRAY[]::text[] AS changed_fields
      FROM coverage_assignments c
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      JOIN assignments a ON a.id = o.assignment_id
      JOIN assignments sa ON sa.id = c.substitute_assignment_id
      LEFT JOIN responsibility_slots s ON s.id = o.slot_id
      WHERE c.self_prepared AND c.status = 'DRAFT'
        AND c.substitute_person_id IS DISTINCT FROM ${callerPersonId}::uuid
        AND c.holder_person_id IS DISTINCT FROM ${callerPersonId}::uuid
        AND (${pa.publish.org} OR o.program_id = ANY(${[...pa.publish.programs]}::uuid[])
             OR ${pa.publish.anchor !== null})
        AND ${PublicationService.publishableDutySql(pa, today)}
        AND ${assignmentCoveredSql(pa.publish, 'sa', today)}
        AND ${minorOkSql(pa.acc.minors, Prisma.raw('sa.person_id'), today)}
      ORDER BY c.start_at, c.id
      LIMIT 500`;
    rows.push(...coverage);
    return awaitingResponseSchema.parse({
      items: rows.map((r) => ({
        ...itemView(
          r,
          r.slot_id ? `slot:${r.slot_id}` : `occurrence:${r.parent_occurrence_id ?? r.id}`,
          now,
        ),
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
      // Batch 3.4B (re-review of L2): a pending cancellation that cascaded to published coverage
      // (requests CANCELLED, confirmed coverage RELEASED; SA43) cannot be discarded. Restoring only
      // the duty would leave those pending changes on a live duty, where a later publication
      // would reinstate the holder and release the substitute without the cancellation that
      // caused it. A cancelled request is permanent history, so the cascade cannot be undone
      // either. The cancellation must be published (or the coverage re-requested afterwards).
      const cascaded = await ctx.tx.$queryRaw<{ n: bigint }[]>`
        SELECT (SELECT count(*) FROM coverage_requirements q
                JOIN coverage_requirement_revisions r
                  ON r.requirement_id = q.id AND r.revision = q.revision
                WHERE q.occurrence_id = ${o.id}::uuid AND q.published_revision IS NOT NULL
                  AND q.published_revision <> q.revision AND r.change_reason = 'DUTY_CANCELLED')
             + (SELECT count(*) FROM coverage_assignments c
                JOIN coverage_assignment_revisions r
                  ON r.coverage_id = c.id AND r.revision = c.revision
                WHERE c.occurrence_id = ${o.id}::uuid AND c.published_revision IS NOT NULL
                  AND c.published_revision <> c.revision AND r.change_reason = 'DUTY_CANCELLED')
               AS n`;
      if (Number(cascaded[0]?.n ?? 0) > 0) {
        throw new AccessRefusal(
          'CONFLICT',
          'This cancellation also cancelled published coverage for the duty. It cannot be discarded; publish it, then request coverage again if the duty is restored.',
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
