import { requestPolicyRederivation } from './schedule-evidence.js';
import { Injectable } from '@nestjs/common';
import {
  type AttendanceBindingLevel,
  type AttendancePolicy,
  type AttendancePolicyBinding,
  type AttendancePolicyListQuery,
  type AttendancePolicyListResponse,
  type AttendancePolicyResolution,
  type AttendancePolicyResolutionDetail,
  type AttendancePolicyResolutionQuery,
  type AttendancePolicyRevision,
  type AttendancePolicyRules,
  attendancePolicyBindingSchema,
  attendancePolicySchema,
  type AttendancePolicySummary,
  type CreateAttendancePolicyBindingRequest,
  type CreateAttendancePolicyRequest,
  type CreateAttendancePolicyRevisionRequest,
  type ReplaceAttendancePolicyBindingRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, localDate, toDbDate } from '../common/local-date.js';
import { redactFreeText } from '../common/redaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { databaseCause } from '../scheduling/scheduling.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import {
  assignmentCoveredSql,
  coverageFor,
  minorOkSql,
  nonSelf,
  openSql,
  protectedPersonSql,
  reaches,
} from '../workforce/scope-coverage.js';
import {
  contextAt,
  historicalProgramCoveredSql,
  type InstantContext,
  loadContextIntervals,
} from './assignment-context.js';
import {
  loadPolicyFacts,
  nextDate,
  type OrganizationRevisionOutcome,
  organizationRevisionFromFacts,
  previousDate,
  resolveFromFacts,
  type ResolutionOutcome,
  storedRulesValid,
  type ResolutionFailure,
  datesBetween,
} from './policy-resolution.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

/** Advisory-lock class per binding target (also taken by the database insert guard). */
const BINDING_TARGET_LOCK_CLASS = 7102;
/** The widest range the internal batched resolver accepts. */
const MAX_RESOLUTION_DAYS = 366;

const NOT_FOUND_POLICY = 'No attendance policy with this ID.';
const NOT_FOUND_BINDING = 'No attendance policy binding with this ID.';
const NOT_FOUND_ASSIGNMENT = 'No such assignment.';

interface PolicyRow {
  id: string;
  name: string;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface RevisionRow {
  id: string;
  policy_id: string;
  revision: number;
  effective_from: Date;
  effective_to: Date | null;
  mode: AttendancePolicyRevision['mode'];
  rules: AttendancePolicyRules;
  reason: string;
  created_by_id: string;
  created_at: Date;
}

interface BindingRow {
  id: string;
  binding_key: string;
  policy_id: string;
  level: AttendanceBindingLevel;
  target_id: string;
  effective_from: Date;
  effective_to: Date | null;
  supersedes_id: string | null;
  reason: string;
  created_by_id: string;
  created_at: Date;
  version: number;
}

const iso = (d: Date) => d.toISOString();

function revisionDto(r: RevisionRow): AttendancePolicyRevision {
  return {
    id: r.id,
    policyId: r.policy_id,
    revision: r.revision,
    effectiveFrom: fromDbDate(r.effective_from),
    effectiveTo: r.effective_to ? fromDbDate(r.effective_to) : null,
    ...rulesOf(r.mode, r.rules),
    reason: r.reason,
    createdById: r.created_by_id,
    createdAt: iso(r.created_at),
  };
}

/** Stored rules are re-validated on every read (review finding S5); invalid ones are never shown as valid. */
function rulesOf(
  mode: AttendancePolicyRevision['mode'],
  rules: unknown,
): {
  mode: AttendancePolicyRevision['mode'];
  rules: AttendancePolicyRules | null;
  rulesValid: boolean;
} {
  const valid = storedRulesValid(mode, rules);
  return { mode, rules: valid ? (rules as AttendancePolicyRules) : null, rulesValid: valid };
}

function bindingDto(b: BindingRow): AttendancePolicyBinding {
  return {
    id: b.id,
    bindingKey: b.binding_key,
    policyId: b.policy_id,
    level: b.level,
    targetId: b.target_id,
    effectiveFrom: fromDbDate(b.effective_from),
    effectiveTo: b.effective_to ? fromDbDate(b.effective_to) : null,
    supersedesId: b.supersedes_id,
    reason: b.reason,
    createdById: b.created_by_id,
    createdAt: iso(b.created_at),
    version: b.version,
  };
}

function failure(outcome: ResolutionFailure): AppException {
  return new AppException(outcome.code, {
    detail: outcome.detail,
    ...(outcome.diagnostic ? { schedule: { attendancePolicyDiagnostic: outcome.diagnostic } } : {}),
  });
}

/**
 * Attendance policies, revisions, bindings and resolution (Phase 4, Batch 4.1;
 * ATTENDANCE-POLICY-ENGINE; API-CONTRACTS §10; P4-D1, P4-D2, P4-D29, P4-D34).
 *
 * **Authority.** Reads need `attendance.read` or `attendance.policies.manage` at ORGANIZATION
 * scope. Writes need `attendance.policies.manage` at ORGANIZATION scope (P4-D2), re-read inside
 * the transaction by {@link AccessMutations} (session, MFA, grants). Resolution needs
 * `attendance.read` covering the assignment on the requested date (historical assignment scope
 * with **current** grants; age protection; SELF for one's own assignment).
 *
 * **Prospective dates (P4-D34).** Every first revision, later revision, first binding and
 * replacement takes effect tomorrow at the earliest, in the organization's time zone, computed
 * from the injected clock. Today or earlier is `RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`.
 *
 * **Lock order.** Access-control lock (shared) → idempotency key → binding target advisory lock
 * (class 7102) → policy row (`FOR SHARE` for bindings, `FOR UPDATE` for revisions) → binding row
 * `FOR UPDATE`. No workforce or scheduling row is locked; reads of them take no lock. Database
 * guards repeat the target lock and policy lock, so writes outside the API serialize the same way.
 */
@Injectable()
export class AttendancePolicyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
  ) {}

  /** The organization's local date, from the injected clock (never the database clock). */
  async today(reader: Reader): Promise<string> {
    return localDate(this.clock.now(), await this.timeZone(reader));
  }

  private async timeZone(reader: Reader): Promise<string> {
    const rows = await reader.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return rows[0]?.tz ?? 'America/Toronto';
  }

  /** P4-D34: an effective date must be after today. */
  private assertProspective(effectiveFrom: string, today: string): void {
    if (effectiveFrom <= today) {
      throw new AccessRefusal(
        'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
        `The effective date must be after today (${today}): the earliest permitted date is ${nextDate(today)}. Changes for today or earlier go through a recalculation (preview, then commit).`,
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  private async assertOrganizationReader(auth: AuthContext): Promise<void> {
    if (
      (await this.authz.can(auth, 'attendance.read', ORGANIZATION_TARGET)) ||
      (await this.authz.can(auth, 'attendance.policies.manage', ORGANIZATION_TARGET))
    ) {
      return;
    }
    await this.authz.recordDenied(
      auth,
      ['attendance.read', 'attendance.policies.manage'],
      'attendance.policies:organization',
    );
    throw new AppException('FORBIDDEN', {
      detail: 'Attendance policies are visible to organization-wide attendance readers only.',
    });
  }

  async list(
    auth: AuthContext,
    query: AttendancePolicyListQuery,
  ): Promise<AttendancePolicyListResponse> {
    await this.assertOrganizationReader(auth);
    const rows = await this.prisma.$queryRaw<(PolicyRow & { latest: RevisionRow })[]>`
      SELECT p.id, p.name::text AS name, p.status::text AS status, p.version, p.created_at,
             p.updated_at,
             (SELECT to_jsonb(r) FROM (
                SELECT id, policy_id, revision, effective_from, effective_to, mode::text AS mode,
                       rules, reason, created_by_id, created_at
                FROM attendance_policy_revisions
                WHERE policy_id = p.id ORDER BY revision DESC LIMIT 1) r) AS latest
      FROM attendance_policies p
      WHERE (${query.status ?? null}::text IS NULL OR p.status::text = ${query.status ?? null})
        AND (${query.cursor ?? null}::uuid IS NULL OR p.id > ${query.cursor ?? null}::uuid)
      ORDER BY p.id
      LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit);
    return {
      items: page.map((row) => this.summary(row, revisionFromJson(row.latest))),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(auth: AuthContext, id: string): Promise<AttendancePolicy> {
    await this.assertOrganizationReader(auth);
    const policy = await this.loadPolicy(this.prisma, id);
    if (!policy) throw new AppException('NOT_FOUND', { detail: NOT_FOUND_POLICY });
    return this.withVisibleBindings(auth, policy);
  }

  /**
   * Age protection (review findings S3, R1): an ASSIGNMENT binding of an age-protected Person is
   * shown only to callers with organization-wide `workforce.read_minors`. Applied to every
   * response that carries a policy's bindings, including idempotent replays.
   */
  private async withVisibleBindings(
    auth: AuthContext,
    policy: AttendancePolicy,
  ): Promise<AttendancePolicy> {
    if (await this.authz.can(auth, 'workforce.read_minors', ORGANIZATION_TARGET)) return policy;
    const today = await this.today(this.prisma);
    const hidden = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM attendance_policy_bindings b JOIN assignments a ON a.id = b.target_id
      WHERE b.policy_id = ${policy.id}::uuid AND b.level = 'ASSIGNMENT'
        AND ${protectedPersonSql(Prisma.raw('a.person_id'), today)}`;
    const hide = new Set(hidden.map((h) => h.id));
    return { ...policy, bindings: policy.bindings.filter((b) => !hide.has(b.id)) };
  }

  /** Whether the actor (grants re-read in the transaction) sees age-protected Persons everywhere. */
  private minorsVisible(auth: AuthContext, grants: readonly EffectiveGrant[], tx: Tx) {
    return this.authz.grantsCover(grants, auth, 'workforce.read_minors', ORGANIZATION_TARGET, tx);
  }

  private summary(row: PolicyRow, latest: AttendancePolicyRevision): AttendancePolicySummary {
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      version: row.version,
      latestRevision: latest,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  private async loadPolicy(reader: Reader, id: string): Promise<AttendancePolicy | null> {
    const policies = await reader.$queryRaw<PolicyRow[]>`
      SELECT id, name::text AS name, status::text AS status, version, created_at, updated_at
      FROM attendance_policies WHERE id = ${id}::uuid`;
    const row = policies[0];
    if (!row) return null;
    const revisions = await reader.$queryRaw<RevisionRow[]>`
      SELECT id, policy_id, revision, effective_from, effective_to, mode::text AS mode, rules,
             reason, created_by_id, created_at
      FROM attendance_policy_revisions WHERE policy_id = ${id}::uuid ORDER BY revision`;
    const bindings = await reader.$queryRaw<BindingRow[]>`
      SELECT id, binding_key, policy_id, level::text AS level, target_id, effective_from,
             effective_to, supersedes_id, reason, created_by_id, created_at, version
      FROM attendance_policy_bindings WHERE policy_id = ${id}::uuid
      ORDER BY level, target_id, effective_from`;
    const dtos = revisions.map(revisionDto);
    const latest = dtos.at(-1);
    if (!latest) return null;
    return attendancePolicySchema.parse({
      ...this.summary(row, latest),
      revisions: dtos,
      bindings: bindings.map(bindingDto),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------------------------

  async create(
    auth: AuthContext,
    input: CreateAttendancePolicyRequest,
    key: string | null,
  ): Promise<IdempotentResult<AttendancePolicy>> {
    const result = await this.write(auth, (tx) =>
      this.idempotency.run(
        tx,
        { actorUserId: auth.user.id, key, scope: 'POST /attendance/policies', body: input },
        (stored) => attendancePolicySchema.parse(stored),
        async () => {
          const today = await this.today(tx);
          this.assertProspective(input.revision.effectiveFrom, today);
          const existing = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM attendance_policies WHERE name = ${input.name}::citext`;
          if (existing.length > 0) {
            throw new AccessRefusal('CONFLICT', 'An attendance policy with this name exists.');
          }
          const id = uuid7();
          const correlationId = getRequestContext()?.correlationId ?? null;
          const now = this.clock.now();
          await tx.$executeRaw`
            INSERT INTO attendance_policies (id, name, status, created_by_id, created_at,
                                             updated_at, correlation_id, version)
            VALUES (${id}::uuid, ${input.name}::citext, 'ACTIVE', ${auth.user.id}::uuid,
                    ${now}::timestamptz, ${now}::timestamptz, ${correlationId}, 1)`;
          await this.insertRevision(tx, auth, id, 1, input.revision, input.reason, now);
          await this.audit.record(
            {
              action: 'attendance.policy.created',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'attendance_policy', id },
              reason: redactFreeText(input.reason),
              details: {
                revision: 1,
                mode: input.revision.mode,
                effectiveFrom: input.revision.effectiveFrom,
              },
            },
            tx,
          );
          const policy = await this.loadPolicy(tx, id);
          if (!policy) throw new Error('created policy not found');
          return { status: 201, body: policy };
        },
      ),
    );
    return { ...result, body: await this.withVisibleBindings(auth, result.body) };
  }

  async createRevision(
    auth: AuthContext,
    policyId: string,
    input: CreateAttendancePolicyRevisionRequest,
    key: string | null,
  ): Promise<IdempotentResult<AttendancePolicy>> {
    const result = await this.write(auth, (tx) =>
      this.idempotency.run(
        tx,
        {
          actorUserId: auth.user.id,
          key,
          scope: `POST /attendance/policies/${policyId}/revisions`,
          body: input,
        },
        (stored) => attendancePolicySchema.parse(stored),
        async () => {
          const policies = await tx.$queryRaw<{ status: string; version: number }[]>`
            SELECT status::text AS status, version FROM attendance_policies
            WHERE id = ${policyId}::uuid FOR UPDATE`;
          const policy = policies[0];
          if (!policy) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_POLICY);
          if (policy.status !== 'ACTIVE') {
            throw new AccessRefusal('POLICY_NOT_ACTIVE', 'This policy is archived.');
          }
          if (policy.version !== input.version) {
            throw new AccessRefusal(
              'CONFLICT',
              'This policy has changed since you loaded it. Reload and try again.',
            );
          }
          const today = await this.today(tx);
          this.assertProspective(input.effectiveFrom, today);
          const latest = (
            await tx.$queryRaw<{ revision: number; effective_from: Date }[]>`
              SELECT revision, effective_from FROM attendance_policy_revisions
              WHERE policy_id = ${policyId}::uuid ORDER BY revision DESC LIMIT 1`
          )[0];
          if (!latest) throw new Error('policy without revision');
          const latestFrom = fromDbDate(latest.effective_from);
          if (input.effectiveFrom <= latestFrom) {
            throw new AccessRefusal(
              'CONFLICT',
              `A new revision must start after the latest revision starts (${latestFrom}).`,
            );
          }
          const now = this.clock.now();
          await tx.$executeRaw`
            UPDATE attendance_policy_revisions
            SET effective_to = ${toDbDate(previousDate(input.effectiveFrom))}::date
            WHERE policy_id = ${policyId}::uuid AND revision = ${latest.revision}`;
          await this.insertRevision(
            tx,
            auth,
            policyId,
            latest.revision + 1,
            input,
            input.reason,
            now,
          );
          // Batch 4.5B-1 (Q3 P1, Q6): every target this policy is bound to on or after the
          // revision's first day.
          await requestPolicyRederivation(tx, {
            effectiveFrom: input.effectiveFrom,
            targets: (
              await tx.$queryRaw<{ level: string; target_id: string }[]>`
                SELECT level::text AS level, target_id FROM attendance_policy_bindings
                WHERE policy_id = ${policyId}::uuid
                  AND (effective_to IS NULL OR effective_to >= ${input.effectiveFrom}::date)`
            ).map((b) => ({ level: b.level, targetId: b.target_id })),
            sourceRef: policyId,
            at: now,
          });
          await tx.$executeRaw`
            UPDATE attendance_policies
            SET version = version + 1, updated_at = ${now}::timestamptz,
                updated_by_id = ${auth.user.id}::uuid
            WHERE id = ${policyId}::uuid`;
          await this.audit.record(
            {
              action: 'attendance.policy.revised',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'attendance_policy', id: policyId },
              reason: redactFreeText(input.reason),
              details: {
                revision: latest.revision + 1,
                mode: input.mode,
                effectiveFrom: input.effectiveFrom,
                previousRevisionEndsOn: previousDate(input.effectiveFrom),
              },
            },
            tx,
          );
          const body = await this.loadPolicy(tx, policyId);
          if (!body) throw new Error('revised policy not found');
          return { status: 201, body };
        },
      ),
    );
    return { ...result, body: await this.withVisibleBindings(auth, result.body) };
  }

  private async insertRevision(
    tx: Tx,
    auth: AuthContext,
    policyId: string,
    revision: number,
    content: { mode: string; rules: AttendancePolicyRules; effectiveFrom: string },
    reason: string,
    now: Date,
  ): Promise<void> {
    const correlationId = getRequestContext()?.correlationId ?? null;
    await tx.$executeRaw`
      INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode,
                                               rules, reason, created_by_id, created_at,
                                               correlation_id)
      VALUES (${uuid7()}::uuid, ${policyId}::uuid, ${revision}, ${toDbDate(content.effectiveFrom)}::date,
              ${content.mode}::attendance_mode, ${JSON.stringify(content.rules)}::jsonb,
              ${redactFreeText(reason)}, ${auth.user.id}::uuid, ${now}::timestamptz,
              ${correlationId})`;
  }

  async createBinding(
    auth: AuthContext,
    input: CreateAttendancePolicyBindingRequest,
    key: string | null,
  ): Promise<IdempotentResult<AttendancePolicyBinding>> {
    return this.write(auth, (tx, grants) =>
      this.idempotency.run(
        tx,
        { actorUserId: auth.user.id, key, scope: 'POST /attendance/policy-bindings', body: input },
        (stored) => attendancePolicyBindingSchema.parse(stored),
        async () => {
          const level = input.level;
          const today = await this.today(tx);
          this.assertProspective(input.effectiveFrom, today);
          const targetId = await this.validTarget(
            tx,
            level,
            input.targetId,
            input.effectiveFrom,
            await this.minorsVisible(auth, grants, tx),
          );
          await this.lockTarget(tx, level, targetId);
          await this.lockBindablePolicy(tx, input.policyId, input.effectiveFrom);
          const existing = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM attendance_policy_bindings
            WHERE level = ${level}::attendance_binding_level AND target_id = ${targetId}::uuid
            ORDER BY effective_from DESC LIMIT 1`;
          if (existing[0]) {
            throw new AccessRefusal(
              'POLICY_BINDING_CONFLICT',
              'This target already has a policy binding. Replace that binding instead of adding another.',
            );
          }
          const id = uuid7();
          await this.insertBinding(tx, auth, {
            id,
            bindingKey: uuid7(),
            policyId: input.policyId,
            level,
            targetId,
            effectiveFrom: input.effectiveFrom,
            supersedesId: null,
            reason: input.reason,
          });
          // Batch 4.5B-1 (Q3 P1, Q6): the bound target, from the binding's first day.
          await requestPolicyRederivation(tx, {
            effectiveFrom: input.effectiveFrom,
            targets: [{ level, targetId }],
            sourceRef: id,
            at: this.clock.now(),
          });
          await this.audit.record(
            {
              action: 'attendance.policy_binding.created',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'attendance_policy_binding', id },
              reason: redactFreeText(input.reason),
              details: {
                policyId: input.policyId,
                level,
                targetId,
                effectiveFrom: input.effectiveFrom,
              },
            },
            tx,
          );
          return { status: 201, body: await this.loadBinding(tx, id) };
        },
      ),
    );
  }

  async replaceBinding(
    auth: AuthContext,
    id: string,
    input: ReplaceAttendancePolicyBindingRequest,
  ): Promise<AttendancePolicyBinding> {
    const result = await this.write(auth, async (tx, grants) => {
      const located = await tx.$queryRaw<{ level: AttendanceBindingLevel; target_id: string }[]>`
        SELECT level::text AS level, target_id FROM attendance_policy_bindings
        WHERE id = ${id}::uuid`;
      const target = located[0];
      if (!target) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_BINDING);
      const minorsOk = await this.minorsVisible(auth, grants, tx);
      const today = await this.today(tx);
      // Age protection (re-review R2): a hidden binding is indistinguishable from a missing one.
      if (target.level === 'ASSIGNMENT' && !minorsOk) {
        const hidden = await tx.$queryRaw<{ hidden: boolean }[]>`
          SELECT ${protectedPersonSql(Prisma.raw('a.person_id'), today)} AS hidden
          FROM assignments a WHERE a.id = ${target.target_id}::uuid`;
        if (hidden[0]?.hidden !== false) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_BINDING);
      }
      this.assertProspective(input.effectiveFrom, today);
      await this.lockTarget(tx, target.level, target.target_id);
      const rows = await tx.$queryRaw<BindingRow[]>`
        SELECT id, binding_key, policy_id, level::text AS level, target_id, effective_from,
               effective_to, supersedes_id, reason, created_by_id, created_at, version
        FROM attendance_policy_bindings WHERE id = ${id}::uuid FOR UPDATE`;
      const current = rows[0];
      if (!current) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_BINDING);
      if (current.effective_to !== null || current.version !== input.version) {
        throw new AccessRefusal(
          'POLICY_BINDING_CONFLICT',
          'This binding has already been replaced or changed. Reload the target’s current binding and try again.',
        );
      }
      const currentFrom = fromDbDate(current.effective_from);
      if (input.effectiveFrom <= currentFrom) {
        throw new AccessRefusal(
          'POLICY_BINDING_CONFLICT',
          `A replacement must start after the current binding starts (${currentFrom}).`,
        );
      }
      await this.validTarget(tx, current.level, current.target_id, input.effectiveFrom, minorsOk);
      await this.lockBindablePolicy(tx, input.policyId, input.effectiveFrom);
      await tx.$executeRaw`
        UPDATE attendance_policy_bindings
        SET effective_to = ${toDbDate(previousDate(input.effectiveFrom))}::date, version = 2
        WHERE id = ${id}::uuid`;
      const successor = uuid7();
      await this.insertBinding(tx, auth, {
        id: successor,
        bindingKey: current.binding_key,
        policyId: input.policyId,
        level: current.level,
        targetId: current.target_id,
        effectiveFrom: input.effectiveFrom,
        supersedesId: id,
        reason: input.reason,
      });
      // Batch 4.5B-1 (Q3 P1, Q6): the bound target, from the replacement's first day.
      await requestPolicyRederivation(tx, {
        effectiveFrom: input.effectiveFrom,
        targets: [{ level: current.level, targetId: current.target_id }],
        sourceRef: successor,
        at: this.clock.now(),
      });
      await this.audit.record(
        {
          action: 'attendance.policy_binding.replaced',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'attendance_policy_binding', id: successor },
          reason: redactFreeText(input.reason),
          details: {
            supersedes: id,
            bindingKey: current.binding_key,
            level: current.level,
            targetId: current.target_id,
            previousPolicyId: current.policy_id,
            policyId: input.policyId,
            effectiveFrom: input.effectiveFrom,
          },
        },
        tx,
      );
      return this.loadBinding(tx, successor);
    });
    return result;
  }

  /** Locks every write to one target's bindings (same class as the database insert guard). */
  private async lockTarget(tx: Tx, level: AttendanceBindingLevel, targetId: string) {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(${BINDING_TARGET_LOCK_CLASS}::int,
                                   hashtext(${`${level}:${targetId}`}))`;
  }

  /** The policy exists, is ACTIVE (locked against archiving) and in force on `from`. */
  private async lockBindablePolicy(tx: Tx, policyId: string, from: string): Promise<void> {
    const rows = await tx.$queryRaw<{ status: string; first_from: Date | null }[]>`
      SELECT p.status::text AS status,
             (SELECT min(effective_from) FROM attendance_policy_revisions r
              WHERE r.policy_id = p.id) AS first_from
      FROM attendance_policies p WHERE p.id = ${policyId}::uuid FOR SHARE OF p`;
    const policy = rows[0];
    if (!policy) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_POLICY);
    if (policy.status !== 'ACTIVE') {
      throw new AccessRefusal('POLICY_NOT_ACTIVE', 'An archived policy cannot be bound.');
    }
    const firstFrom = policy.first_from ? fromDbDate(policy.first_from) : null;
    if (firstFrom === null || from < firstFrom) {
      throw new AccessRefusal(
        'CONFLICT',
        `The policy takes effect on ${firstFrom ?? 'an unknown date'}; a binding cannot start before it.`,
      );
    }
  }

  /**
   * The binding target, validated for its level: the organization for ORGANIZATION (a supplied
   * id must be the organization's); an existing ACTIVE position or program; a non-cancelled
   * assignment still in effect on `from`. DEPARTMENT was refused by the request schema.
   */
  private async validTarget(
    tx: Tx,
    level: AttendanceBindingLevel,
    suppliedTargetId: string | undefined,
    from: string,
    minorsOk: boolean,
  ): Promise<string> {
    // The database stores and locks the lowercase form (review finding 6).
    const targetId = suppliedTargetId?.toLowerCase();
    const invalid = (detail: string) =>
      new AppException('VALIDATION_FAILED', {
        detail,
        errors: [{ location: 'body', path: 'targetId', code: 'invalid_target', message: detail }],
      });
    if (level === 'ORGANIZATION') {
      const org = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM organizations LIMIT 1`;
      const orgId = org[0]?.id;
      if (!orgId) throw new AccessRefusal('CONFLICT', 'The organization is not set up yet.');
      if (targetId !== undefined && targetId !== orgId) {
        throw invalid('The organization default must target the organization itself.');
      }
      return orgId;
    }
    if (targetId === undefined) throw invalid('A target is required for this level.');
    if (level === 'ASSIGNMENT') {
      const today = await this.today(tx);
      const rows = await tx.$queryRaw<
        { status: string; end_date: Date | null; protected: boolean }[]
      >`
        SELECT a.status::text AS status, a.end_date,
               ${protectedPersonSql(Prisma.raw('a.person_id'), today)} AS protected
        FROM assignments a WHERE a.id = ${targetId}::uuid`;
      const a = rows[0];
      // Age protection (re-review R2): without organization-wide read_minors, an age-protected
      // Person's assignment is answered exactly like a missing one.
      if (!a || a.status === 'CANCELLED' || (a.protected && !minorsOk)) {
        throw invalid('No such assignment.');
      }
      if (a.end_date !== null && fromDbDate(a.end_date) < from) {
        throw invalid('The assignment ends before this binding would start.');
      }
      return targetId;
    }
    const table = level === 'POSITION' ? Prisma.raw('positions') : Prisma.raw('programs');
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM ${table} WHERE id = ${targetId}::uuid`;
    if (rows[0]?.status !== 'ACTIVE') {
      throw invalid(`No such active ${level === 'POSITION' ? 'position' : 'program'}.`);
    }
    return targetId;
  }

  private async insertBinding(
    tx: Tx,
    auth: AuthContext,
    b: {
      id: string;
      bindingKey: string;
      policyId: string;
      level: AttendanceBindingLevel;
      targetId: string;
      effectiveFrom: string;
      supersedesId: string | null;
      reason: string;
    },
  ): Promise<void> {
    const correlationId = getRequestContext()?.correlationId ?? null;
    await tx.$executeRaw`
      INSERT INTO attendance_policy_bindings (id, binding_key, policy_id, level, target_id,
                                              effective_from, supersedes_id, reason,
                                              created_by_id, created_at, correlation_id, version)
      VALUES (${b.id}::uuid, ${b.bindingKey}::uuid, ${b.policyId}::uuid,
              ${b.level}::attendance_binding_level, ${b.targetId}::uuid,
              ${toDbDate(b.effectiveFrom)}::date, ${b.supersedesId}::uuid,
              ${redactFreeText(b.reason)}, ${auth.user.id}::uuid, ${this.clock.now()}::timestamptz,
              ${correlationId}, 1)`;
  }

  private async loadBinding(reader: Reader, id: string): Promise<AttendancePolicyBinding> {
    const rows = await reader.$queryRaw<BindingRow[]>`
      SELECT id, binding_key, policy_id, level::text AS level, target_id, effective_from,
             effective_to, supersedes_id, reason, created_by_id, created_at, version
      FROM attendance_policy_bindings WHERE id = ${id}::uuid`;
    const row = rows[0];
    if (!row) throw new Error('binding not found');
    return bindingDto(row);
  }

  /** Runs a policy write under the shared access-control lock; maps database refusals. */
  private async write<T>(
    auth: AuthContext,
    work: (tx: Tx, grants: EffectiveGrant[]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.mutations.run(auth, ['attendance.policies.manage'], work, {
        lock: 'shared',
      });
    } catch (error) {
      throw mapPolicyDatabaseError(error);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------------------------

  /** `GET /attendance/policy-resolution` (API-CONTRACTS §10). */
  async resolveForCaller(
    auth: AuthContext,
    query: AttendancePolicyResolutionQuery,
  ): Promise<AttendancePolicyResolution> {
    return this.prisma.$transaction(
      async (tx) => {
        await this.assertMayResolve(auth, tx, query.assignmentId, query.date);
        const outcome = resolveFromFacts(
          await loadPolicyFacts(tx, {
            assignmentIds: [query.assignmentId],
            from: query.date,
            to: query.date,
          }),
          query.assignmentId,
          query.date,
        );
        if (!outcome.ok) throw failure(outcome);
        const r = outcome.resolution;
        return {
          assignmentId: r.assignmentId,
          date: r.date,
          level: r.level,
          targetId: r.targetId,
          policyId: r.policyId,
          revisionId: r.revisionId,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * `attendance.read` covering the assignment **on the requested date** with the caller's
   * **current** grants (Owner clarification 2026-11-19: historical access survives the end of
   * an assignment, never the loss of the reader's permissions), age protection by
   * `workforce.read_minors` today, or SELF for one's own assignment. Hidden is `404`.
   *
   * Batch 4.1A (S4 correction, H2): a PROGRAM grant covers the assignment only through the
   * program it was in **on the requested date**, from the recorded context history: exactly one
   * reliable program that day, within the reader's current active program grants. A date with
   * an unknown interval or with two programs is not covered by a PROGRAM grant (privacy-
   * preserving `404`, no context diagnostic). Organization-wide readers and SELF are unaffected;
   * ASSIGNED_PEOPLE keeps its supervision rule on the date. Runs before resolution, so an
   * ASSIGNMENT binding never bypasses it.
   */
  private async assertMayResolve(
    auth: AuthContext,
    tx: Tx,
    assignmentId: string,
    date: string,
  ): Promise<void> {
    const grants = await this.authz.loadGrants(auth.user.id, tx);
    const rows = await tx.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM assignments WHERE id = ${assignmentId}::uuid`;
    const assignment = rows[0];
    const own =
      assignment !== undefined &&
      typeof auth.user.personId === 'string' &&
      auth.user.personId === assignment.person_id &&
      grants.some((g) => g.scopeType === 'SELF' && g.permissions.has('attendance.read'));
    if (own) return;
    const coverage = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.read',
      'workforce.read_minors',
    ] as const);
    if (!reaches(coverage['attendance.read'])) {
      await this.authz.recordDenied(auth, ['attendance.read'], 'attendance.policy-resolution');
      throw new AppException('FORBIDDEN', {
        detail: 'You do not have permission to perform this action.',
      });
    }
    if (!assignment) throw new AppException('NOT_FOUND', { detail: NOT_FOUND_ASSIGNMENT });
    const today = await this.today(tx);
    const read = coverage['attendance.read'];
    const tz = await this.timeZone(tx);
    const covered = read.org
      ? Prisma.sql`TRUE`
      : Prisma.sql`(${assignmentCoveredSql({ ...read, programs: [] }, 'a', date)}
          OR (${openSql('a', date)}
              AND ${historicalProgramCoveredSql(read.programs, 'a', tz, date)}))`;
    const visible = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT (${covered}
              AND ${minorOkSql(coverage['workforce.read_minors'], Prisma.raw('a.person_id'), today)}) AS ok
      FROM assignments a WHERE a.id = ${assignmentId}::uuid`;
    if (visible[0]?.ok !== true) {
      throw new AppException('NOT_FOUND', { detail: NOT_FOUND_ASSIGNMENT });
    }
  }

  /**
   * Internal: the policy of one assignment on one date (no authorization; callers decide
   * access). Throws the resolution failure as an {@link AppException}.
   */
  async resolvePolicy(
    assignmentId: string,
    localDateValue: string,
    reader?: Tx,
  ): Promise<AttendancePolicyResolutionDetail> {
    const run = async (tx: Tx) => {
      const outcome = resolveFromFacts(
        await loadPolicyFacts(tx, {
          assignmentIds: [assignmentId],
          from: localDateValue,
          to: localDateValue,
        }),
        assignmentId,
        localDateValue,
      );
      if (!outcome.ok) throw failure(outcome);
      return outcome.resolution;
    };
    return reader
      ? run(reader)
      : this.prisma.$transaction(run, {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        });
  }

  /**
   * Internal batched resolver: every in-effect (assignment, date) of a Person over
   * `[from, to]`, from one snapshot and a fixed number of statements. Keys are
   * `${assignmentId}|${date}`; failures are returned, not thrown.
   */
  async resolveForPerson(
    personId: string,
    from: string,
    to: string,
    reader?: Tx,
  ): Promise<Map<string, ResolutionOutcome>> {
    const dates = datesBetween(from, to);
    if (dates.length === 0 || dates.length > MAX_RESOLUTION_DAYS) {
      throw new AppException('VALIDATION_FAILED', {
        detail: `The range must cover 1 to ${MAX_RESOLUTION_DAYS} days.`,
      });
    }
    const run = async (tx: Tx) => {
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM assignments
        WHERE person_id = ${personId}::uuid AND status <> 'CANCELLED'
          AND start_date <= ${to}::date AND (end_date IS NULL OR end_date >= ${from}::date)
        ORDER BY id`;
      const facts = await loadPolicyFacts(tx, {
        assignmentIds: ids.map((r) => r.id),
        from,
        to,
      });
      const out = new Map<string, ResolutionOutcome>();
      for (const { id } of ids) {
        const a = facts.assignments.get(id);
        if (!a) continue;
        for (const date of dates) {
          if (date < a.startDate || (a.endDate !== null && date > a.endDate)) continue;
          out.set(`${id}|${date}`, resolveFromFacts(facts, id, date));
        }
      }
      return out;
    };
    return reader
      ? run(reader)
      : this.prisma.$transaction(run, {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        });
  }

  /**
   * Internal (P4-D29): the ORGANIZATION policy revision in force on `date`, which supplies the
   * whole-session rules of a physical session starting that day. Independent of any
   * assignment's winning policy. Batch 4.3 records the chosen revision on the session.
   */
  /**
   * Internal (Batch 4.1A, H2): the assignment's recorded position and program at one instant,
   * for later batches that record instants (attendance capture). Unknown or unreliable history
   * is `UNKNOWN`; the current values are never substituted. No authorization: callers decide.
   */
  async contextAt(assignmentId: string, instant: Date, reader?: Tx): Promise<InstantContext> {
    const r: Reader = reader ?? this.prisma;
    const intervals = await loadContextIntervals(r, await this.timeZone(r), [assignmentId]);
    return contextAt(intervals.get(assignmentId) ?? [], instant);
  }

  async organizationRevision(date: string, reader?: Tx): Promise<OrganizationRevisionOutcome> {
    const run = async (tx: Tx) =>
      organizationRevisionFromFacts(
        await loadPolicyFacts(tx, { assignmentIds: [], from: date, to: date }),
        date,
      );
    return reader
      ? run(reader)
      : this.prisma.$transaction(run, {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        });
  }
}

function revisionFromJson(json: unknown): AttendancePolicyRevision {
  const r = json as Record<string, unknown>;
  return {
    id: r.id as string,
    policyId: r.policy_id as string,
    revision: r.revision as number,
    effectiveFrom: (r.effective_from as string).slice(0, 10),
    effectiveTo: r.effective_to ? (r.effective_to as string).slice(0, 10) : null,
    ...rulesOf(r.mode as AttendancePolicyRevision['mode'], r.rules),
    reason: r.reason as string,
    createdById: r.created_by_id as string,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

/**
 * Database refusals that only a race the service checks could not order (or a write outside
 * the API) can reach: overlapping bindings (AI7), broken chains (AI8, AI21), duplicate names.
 */
export function mapPolicyDatabaseError(error: unknown): unknown {
  if (error instanceof AppException) return error;
  const cause = databaseCause(error);
  const message = cause.message ?? '';
  // Batch 4.5B-1 (review L1): the policy producer's KEY SHARE locks can meet a publication's
  // later Person batch (40P01) or outlast the transaction limit (P2028): retryable, nothing
  // written.
  const prismaCode = (error as { code?: unknown }).code;
  // Batch 4.6B PR-2: a recalculation preview holds the policy row (55P03 lock timeout) or
  // reads one snapshot (40001 serialization failure): equally retryable, nothing written.
  if (
    cause.code === '40P01' ||
    cause.code === '40001' ||
    cause.code === '55P03' ||
    prismaCode === 'P2028' ||
    prismaCode === 'P2034'
  ) {
    return new AppException('CONFLICT', {
      detail:
        'Attendance was being updated for the affected people. Nothing was changed; try again.',
    });
  }
  if (cause.code === '23P01' && message.includes('attendance_policy_bindings')) {
    return new AppException('POLICY_BINDING_CONFLICT', {
      detail: 'Another binding for this target covers those dates.',
    });
  }
  if (cause.code === '23505' && message.includes('attendance_policies_name_key')) {
    return new AppException('CONFLICT', { detail: 'An attendance policy with this name exists.' });
  }
  // Batch 4.6B PR-2: a revision effective on or before recorded attendance without a committed
  // recalculation in the same transaction (attendance_policy_revision_evidence_check).
  if (cause.code === '23514' && message.includes('needs a recalculation')) {
    return new AppException('RETROACTIVE_CHANGE_REQUIRES_RECALCULATION', {
      detail:
        'Attendance is already recorded on or after this effective date. Use a recalculation (preview, then commit) for this change.',
    });
  }
  if (!['23P01', '23505', '23514', '23503'].includes(cause.code ?? '')) return error;
  if (/binding/i.test(message)) {
    return new AppException('POLICY_BINDING_CONFLICT', {
      detail: 'The target’s bindings changed while you were editing them. Reload and try again.',
    });
  }
  if (/attendance_polic|policy|revision/i.test(message)) {
    return new AppException('CONFLICT', {
      detail: 'The policy changed while you were editing it. Reload and try again.',
    });
  }
  return error;
}
