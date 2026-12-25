import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  ATTENDANCE_RECALCULATION_MAX_DAYS_BACK,
  ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS,
  ATTENDANCE_RECALCULATION_TOKEN_TTL_SECONDS,
  type AttendanceRecalculation,
  type AttendanceRecalculationCommit,
  type AttendanceRecalculationCounts,
  type AttendanceRecalculationList,
  type AttendanceRecalculationListQuery,
  type AttendanceRecalculationPreview,
  type AttendanceRecalculationProposal,
  attendanceRecalculationCountsSchema,
  attendanceRecalculationSchema,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { idempotencyKeyRequired } from '../attendance-correction/attendance-correction.service.js';
import { deriveWindow } from '../attendance-derivation/derive.js';
import { loadWindow, windowReadCache } from '../attendance-derivation/derivation-inputs.js';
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
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { canonicalJson } from '../scheduling/publication.service.js';
import { uuid7 } from '../scheduling/uuid7.js';
import { mapPolicyDatabaseError } from './attendance-policy.service.js';
import { previousDate } from './policy-resolution.js';
import {
  type PersonDay,
  policyRederivationCandidates,
  requestPolicyRederivationDays,
  takePolicyFence,
} from './schedule-evidence.js';

type Tx = Prisma.TransactionClient;

/** Advisory-lock class: one recalculation preview or commit at a time (RECALCULATION_BUSY). */
const RECALCULATION_LOCK_CLASS = 7431;
/** The OPEN exceptions an owner-day derivation owns (derivation.ts OWNER_TYPES). */
const OWNER_TYPES = new Set([
  'UNSCHEDULED_ATTENDANCE',
  'AMBIGUOUS_ALLOCATION',
  'UNAUTHORIZED_OVERLAP',
  'REQUIRED_BREAK_NOT_TAKEN',
  'LOCATION_MISMATCH',
]);
const SEGMENT_TYPES = new Set(['LATE_START', 'EARLY_DEPARTURE']);
/** Generous interactive-transaction limits: the preview derives up to 500 Person-days. */
const PREVIEW_TX = { maxWait: 5_000, timeout: 120_000 };
const COMMIT_TX = { maxWait: 5_000, timeout: 60_000 };
const CHECK_TX = { maxWait: 5_000, timeout: 10_000 };

const NOT_FOUND_POLICY = 'No attendance policy with this ID.';
const BUSY = 'Another recalculation is being previewed or committed. Try again shortly.';

interface Eligible {
  readonly today: string;
  readonly latestRevision: number;
  readonly targets: { level: string; targetId: string }[];
}

interface RecalculationRow {
  id: string;
  policy_id: string;
  revision_id: string;
  revision: number;
  effective_from: Date;
  committed_on: Date;
  reason: string;
  created_by_id: string;
  created_at: Date;
  previewed: unknown;
  affected_person_days: number;
  pending: number;
}

const key = (d: PersonDay) => `${d.personId}|${d.date}`;

/**
 * Batch 4.6B PR-2: policy recalculation (ATTENDANCE-POLICY-ENGINE §6; API-CONTRACTS §10;
 * OPEN-DECISIONS §0z D-1; BATCH-4.6B-PR2-NOTES.md).
 *
 * **What a recalculation is.** The next revision of an ACTIVE policy that has no later revision,
 * effective on a past date (today at the latest, 62 days back at the earliest), with the same
 * session rules as the revision it follows (C-1), plus durable recompute requests for every
 * Person-day it can affect (at most 500, provisional). Nothing else is written: evidence is never
 * changed, bindings stay prospective, and the existing consumer re-derives each day; a changed
 * assignment-day hash then invalidates its decisions in the database (AI16). Until a day is
 * re-derived it is recompute-pending and never settled (OPEN-DECISIONS §0aa decision 5).
 *
 * **Preview.** Under the access lock (shared) and the recalculation lock, the proposed revision is
 * inserted inside a SAVEPOINT, every candidate Person-day is derived in memory with it (the
 * consumer's own `loadWindow` and `deriveWindow`) and compared with what is stored, and the
 * savepoint is rolled back. Only an audit row remains. The token is an HMAC (HKDF of the server
 * secret, its own label) of the actor, the proposal, the organization date, the expiry, the counts
 * shown and a fingerprint of everything the counts depend on: the policy's version and bindings,
 * every revision and binding in the organization, the candidate set and, per candidate, the stored
 * day and assignment-day results, decisions, pending recompute requests, evidence and exceptions.
 *
 * **Commit.** Under the access lock (shared), the idempotency key, the recalculation lock, the
 * policy row (`FOR UPDATE`) and the policy fence (exclusive; the consumer holds it shared, so no
 * window is derived with the old revision after the candidates are read), the fingerprint is
 * recomputed and the token verified: any difference refuses the whole commit (`409
 * RECALCULATION_PREVIEW_STALE`), nothing written. Then, in the same transaction: the revision,
 * the requests (the existing policy producer, which must request exactly the fingerprinted set),
 * the record and its days, the policy version, and the audit rows. All or nothing.
 */
@Injectable()
export class AttendanceRecalculationService {
  private readonly tokenKey: Buffer;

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
    if (!secret) throw new Error('A server secret is required for recalculation preview tokens');
    this.tokenKey = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms recalculation preview token v1', 32),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Preview
  // -------------------------------------------------------------------------------------------

  async preview(
    auth: AuthContext,
    input: AttendanceRecalculationProposal,
  ): Promise<AttendanceRecalculationPreview> {
    // Review M1: authority and MFA are checked in a short transaction under the access lock;
    // the dry run then runs without it (the commit re-checks everything), so a long preview never
    // holds up access-control mutations.
    await this.write(auth, (tx) => this.eligible(tx, input, false), CHECK_TX);
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Review M2: the policy row before the revision row (the policy service's order), so a
          // concurrent prospective revision waits instead of deadlocking. Review L3: one
          // snapshot (REPEATABLE READ) for the fingerprint and the dry run.
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
          await this.busy(tx);
          const eligible = await this.eligible(tx, input, true);
          const candidates = await this.candidates(tx, input, eligible);
          const fingerprint = await this.fingerprint(tx, input.policyId, eligible, candidates);
          const counts = await this.dryRun(tx, auth, input, eligible, candidates);
          const expiresAt = new Date(
            this.clock.now().getTime() + ATTENDANCE_RECALCULATION_TOKEN_TTL_SECONDS * 1000,
          );
          await this.audit.record(
            {
              action: 'attendance.recalculation.previewed',
              actor: { type: 'USER', userId: auth.user.id },
              subject: { type: 'attendance_policy', id: input.policyId },
              details: {
                effectiveFrom: input.effectiveFrom,
                today: eligible.today,
                ...flat(counts),
              },
            },
            tx,
          );
          return {
            policyId: input.policyId,
            effectiveFrom: input.effectiveFrom,
            today: eligible.today,
            counts,
            previewToken: this.token(auth, input, eligible.today, fingerprint, counts, expiresAt),
            expiresAt: expiresAt.toISOString(),
          };
        },
        { ...PREVIEW_TX, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    } catch (error) {
      if (error instanceof AccessRefusal) {
        if (error.audit) {
          await this.audit.record({
            action: error.audit.action,
            outcome: 'DENIED',
            actor: { type: 'USER', userId: auth.user.id },
            ...(error.audit.subject ? { subject: error.audit.subject } : {}),
            details: error.audit.details,
          });
        }
        throw new AppException(error.code, { detail: error.detail, ...error.options });
      }
      throw mapPolicyDatabaseError(error);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Commit
  // -------------------------------------------------------------------------------------------

  async commit(
    auth: AuthContext,
    input: AttendanceRecalculationCommit,
    idempotencyKey: string | null,
  ): Promise<IdempotentResult<AttendanceRecalculation>> {
    if (idempotencyKey === null) throw idempotencyKeyRequired();
    return this.write(
      auth,
      (tx) =>
        this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key: idempotencyKey,
            scope: 'POST /attendance/recalculations',
            body: input,
          },
          (stored) => attendanceRecalculationSchema.parse(stored),
          async () => {
            await this.busy(tx);
            const eligible = await this.eligible(tx, input, true);
            // Review: the fence before the candidates, so no window is derived with the old
            // revision once they are read (the consumer holds it shared).
            await takePolicyFence(tx);
            const candidates = await this.candidates(tx, input, eligible);
            const fingerprint = await this.fingerprint(tx, input.policyId, eligible, candidates);
            this.verifyToken(auth, input, eligible.today, fingerprint);

            const now = this.clock.now();
            const recalculationId = uuid7();
            const revisionId = await this.insertRevision(
              tx,
              auth,
              input,
              eligible.latestRevision,
              now,
            );
            const requested = await requestPolicyRederivationDays(tx, {
              effectiveFrom: input.effectiveFrom,
              targets: eligible.targets,
              sourceRef: recalculationId,
              at: now,
            });
            // The producer must request exactly the set that was fingerprinted (a Person-day whose
            // first evidence committed in between makes the preview stale; nothing is written).
            if (
              requested.length !== candidates.length ||
              requested.some((d, i) => key(d) !== key(candidates[i]!))
            ) {
              throw this.stale(input, 'candidates');
            }
            await tx.$executeRaw`
              INSERT INTO attendance_recalculations (id, policy_id, revision_id, effective_from,
                committed_on, affected_person_days, previewed, preview_fingerprint, reason,
                created_by_id, created_at, correlation_id)
              VALUES (${recalculationId}::uuid, ${input.policyId}::uuid, ${revisionId}::uuid,
                ${toDbDate(input.effectiveFrom)}::date, ${toDbDate(eligible.today)}::date,
                ${requested.length}, ${JSON.stringify(input.counts)}::jsonb, ${fingerprint},
                ${redactFreeText(input.reason)}, ${auth.user.id}::uuid, ${now}::timestamptz,
                ${getRequestContext()?.correlationId ?? null})`;
            if (requested.length > 0) {
              await tx.$executeRaw`
                INSERT INTO attendance_recalculation_days (recalculation_id, person_id, local_date)
                SELECT ${recalculationId}::uuid, x.person_id, x.local_date
                FROM unnest(${requested.map((d) => d.personId)}::uuid[],
                            ${requested.map((d) => d.date)}::date[]) AS x(person_id, local_date)`;
            }
            await tx.$executeRaw`
              UPDATE attendance_policies
              SET version = version + 1, updated_at = ${now}::timestamptz,
                  updated_by_id = ${auth.user.id}::uuid
              WHERE id = ${input.policyId}::uuid`;
            const actor = { type: 'USER' as const, userId: auth.user.id };
            await this.audit.record(
              {
                action: 'attendance.policy.revised',
                actor,
                subject: { type: 'attendance_policy', id: input.policyId },
                reason: redactFreeText(input.reason),
                details: {
                  revision: eligible.latestRevision + 1,
                  mode: input.mode,
                  effectiveFrom: input.effectiveFrom,
                  previousRevisionEndsOn: previousDate(input.effectiveFrom),
                  retroactive: true,
                  recalculationId,
                },
              },
              tx,
            );
            await this.audit.record(
              {
                action: 'attendance.recalculation.committed',
                actor,
                subject: { type: 'attendance_recalculation', id: recalculationId },
                reason: redactFreeText(input.reason),
                details: {
                  policyId: input.policyId,
                  revision: eligible.latestRevision + 1,
                  effectiveFrom: input.effectiveFrom,
                  committedOn: eligible.today,
                  requestedPersonDays: requested.length,
                  ...flat(input.counts),
                },
              },
              tx,
            );
            const body = await this.load(tx, recalculationId);
            if (!body) throw new Error('committed recalculation not found');
            return { status: 201, body };
          },
        ),
      COMMIT_TX,
    );
  }

  // -------------------------------------------------------------------------------------------
  // Reads (organization-wide attendance.read or attendance.policies.manage, like policies)
  // -------------------------------------------------------------------------------------------

  async list(
    auth: AuthContext,
    q: AttendanceRecalculationListQuery,
  ): Promise<AttendanceRecalculationList> {
    await this.assertReader(auth);
    const rows = await this.rows(
      this.prisma,
      Prisma.sql`WHERE (${q.policyId ?? null}::uuid IS NULL OR c.policy_id = ${q.policyId ?? null}::uuid)
        AND (${q.cursor ?? null}::uuid IS NULL OR c.id < ${q.cursor ?? null}::uuid)
      ORDER BY c.id DESC LIMIT ${q.limit + 1}`,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(toDto),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(auth: AuthContext, id: string): Promise<AttendanceRecalculation> {
    await this.assertReader(auth);
    const found = await this.load(this.prisma, id);
    if (!found) throw new AppException('NOT_FOUND', { detail: 'No recalculation with this ID.' });
    return found;
  }

  private async assertReader(auth: AuthContext): Promise<void> {
    if (
      (await this.authz.can(auth, 'attendance.read', ORGANIZATION_TARGET)) ||
      (await this.authz.can(auth, 'attendance.policies.manage', ORGANIZATION_TARGET))
    ) {
      return;
    }
    await this.authz.recordDenied(
      auth,
      ['attendance.read', 'attendance.policies.manage'],
      'attendance.recalculations:organization',
    );
    throw new AppException('FORBIDDEN', {
      detail: 'Recalculations are visible to organization-wide attendance readers only.',
    });
  }

  private async load(
    reader: Tx | PrismaService,
    id: string,
  ): Promise<AttendanceRecalculation | null> {
    const rows = await this.rows(reader, Prisma.sql`WHERE c.id = ${id}::uuid`);
    return rows[0] ? toDto(rows[0]) : null;
  }

  private rows(reader: Tx | PrismaService, where: Prisma.Sql): Promise<RecalculationRow[]> {
    return reader.$queryRaw<RecalculationRow[]>`
      SELECT c.id, c.policy_id, c.revision_id, v.revision, c.effective_from, c.committed_on,
             c.reason, c.created_by_id, c.created_at, c.previewed, c.affected_person_days,
             (SELECT count(*)::int FROM attendance_recalculation_days d
              WHERE d.recalculation_id = c.id
                AND EXISTS (SELECT 1 FROM attendance_recompute_requests r
                            WHERE r.person_id = d.person_id AND r.local_date = d.local_date
                              AND r.processed_at IS NULL)) AS pending
      FROM attendance_recalculations c
      JOIN attendance_policy_revisions v ON v.id = c.revision_id
      ${where}`;
  }

  // -------------------------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------------------------

  private async write<T>(
    auth: AuthContext,
    work: (tx: Tx) => Promise<T>,
    transaction: { maxWait: number; timeout: number },
  ): Promise<T> {
    try {
      return await this.mutations.run(auth, ['attendance.policies.manage'], work, {
        lock: 'shared',
        transaction,
      });
    } catch (error) {
      throw mapPolicyDatabaseError(error);
    }
  }

  private async busy(tx: Tx): Promise<void> {
    const got = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${RECALCULATION_LOCK_CLASS}::int, 1) AS ok`;
    if (got[0]?.ok !== true) throw new AccessRefusal('RECALCULATION_BUSY', BUSY);
  }

  /** D-1 eligibility, re-read in the transaction (the commit locks the policy row first). */
  private async eligible(
    tx: Tx,
    input: AttendanceRecalculationProposal,
    lock: boolean,
  ): Promise<Eligible> {
    const policies = lock
      ? await tx.$queryRaw<{ status: string; version: number }[]>`
          SELECT status::text AS status, version FROM attendance_policies
          WHERE id = ${input.policyId}::uuid FOR UPDATE`
      : await tx.$queryRaw<{ status: string; version: number }[]>`
          SELECT status::text AS status, version FROM attendance_policies
          WHERE id = ${input.policyId}::uuid`;
    const policy = policies[0];
    if (!policy) throw new AccessRefusal('NOT_FOUND', NOT_FOUND_POLICY);
    if (policy.status !== 'ACTIVE') {
      throw new AccessRefusal('RECALCULATION_NOT_ELIGIBLE', 'This policy is archived.');
    }
    if (policy.version !== input.version) {
      throw new AccessRefusal(
        'CONFLICT',
        'This policy has changed since you loaded it. Reload and try again.',
      );
    }
    const tz = (
      await tx.$queryRaw<{ tz: string }[]>`
        SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`
    )[0]!.tz;
    const today = localDate(this.clock.now(), tz);
    const earliest = shift(today, -ATTENDANCE_RECALCULATION_MAX_DAYS_BACK);
    if (input.effectiveFrom > today) {
      throw new AccessRefusal(
        'RECALCULATION_OUT_OF_RANGE',
        `A recalculation takes effect today (${today}) or earlier. Use a new revision for a later date.`,
      );
    }
    if (input.effectiveFrom < earliest) {
      throw new AccessRefusal(
        'RECALCULATION_OUT_OF_RANGE',
        `A recalculation reaches back at most ${ATTENDANCE_RECALCULATION_MAX_DAYS_BACK} days (to ${earliest}).`,
      );
    }
    const latest = (
      await tx.$queryRaw<
        { revision: number; effective_from: Date; rules: unknown; mode: string }[]
      >`
        SELECT revision, effective_from, rules, mode::text AS mode FROM attendance_policy_revisions
        WHERE policy_id = ${input.policyId}::uuid ORDER BY revision DESC LIMIT 1`
    )[0];
    if (!latest) throw new Error('policy without revision');
    const latestFrom = fromDbDate(latest.effective_from);
    if (latestFrom >= input.effectiveFrom) {
      throw new AccessRefusal(
        'RECALCULATION_NOT_ELIGIBLE',
        `Only the next revision of a policy can be recalculated, and it must start after the latest revision starts (${latestFrom}).`,
      );
    }
    // Review I1 (fail-closed pending an Owner decision, OPEN-DECISIONS §0ab): a recalculation
    // keeps the attendance mode; TIMED, PRESENCE and NONE interpret recorded evidence differently.
    if (latest.mode !== input.mode) {
      throw new AccessRefusal(
        'RECALCULATION_NOT_ELIGIBLE',
        `A recalculation cannot change the attendance mode (${latest.mode}). Keep the mode of the current revision.`,
      );
    }
    const before = (latest.rules as { session?: unknown } | null)?.session;
    if (canonicalJson(before ?? null) !== canonicalJson(input.rules.session ?? null)) {
      throw new AccessRefusal(
        'RECALCULATION_SESSION_RULES_CHANGED',
        'A recalculation cannot change session rules: recorded sessions keep the rules they started with. Keep the session rules of the current revision.',
      );
    }
    const targets = (
      await tx.$queryRaw<{ level: string; target_id: string }[]>`
        SELECT level::text AS level, target_id FROM attendance_policy_bindings
        WHERE policy_id = ${input.policyId}::uuid
          AND (effective_to IS NULL OR effective_to >= ${input.effectiveFrom}::date)
        ORDER BY level, target_id, effective_from`
    ).map((b) => ({ level: b.level, targetId: b.target_id }));
    return { today, latestRevision: latest.revision, targets };
  }

  private async candidates(
    tx: Tx,
    input: AttendanceRecalculationProposal,
    eligible: Eligible,
  ): Promise<PersonDay[]> {
    const days = await policyRederivationCandidates(tx, input.effectiveFrom, eligible.targets);
    if (days.length > ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS) {
      throw new AccessRefusal(
        'RECALCULATION_LIMIT_EXCEEDED',
        `This recalculation would re-derive ${days.length} Person-days; at most ${ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS} are allowed. Choose a later effective date.`,
      );
    }
    return days;
  }

  /**
   * SHA-256 of everything the preview's counts depend on (see the class comment). Equal
   * fingerprints mean the dry run would give the same counts.
   */
  private async fingerprint(
    tx: Tx,
    policyId: string,
    eligible: Eligible,
    candidates: readonly PersonDay[],
  ): Promise<Buffer> {
    const global = (
      await tx.$queryRaw<{ g: string }[]>`
        SELECT concat_ws('|',
          (SELECT concat_ws(',', status, version) FROM attendance_policies WHERE id = ${policyId}::uuid),
          -- Review L2: every row version (xmin), not an aggregate that a change can leave equal.
          (SELECT md5(coalesce(string_agg(id::text || ':' || xmin::text, ',' ORDER BY id), ''))
             FROM attendance_policy_revisions),
          (SELECT md5(coalesce(string_agg(id::text || ':' || xmin::text, ',' ORDER BY id), ''))
             FROM attendance_policy_bindings),
          (SELECT timezone FROM organizations LIMIT 1)) AS g`
    )[0]!.g;
    const rows = candidates.length
      ? (
          await tx.$queryRaw<{ f: string | null }[]>`
            WITH c AS (
              SELECT * FROM unnest(${candidates.map((d) => d.personId)}::uuid[],
                                   ${candidates.map((d) => d.date)}::date[]) AS c(person_id, local_date)
            )
            SELECT string_agg(concat_ws(';', c.person_id, c.local_date,
              (SELECT concat_ws(',', d.derivation_state, encode(d.derivation_hash, 'hex'),
                                d.derivation_version, d.computed_at, d.derived_at)
               FROM attendance_days d
               WHERE d.person_id = c.person_id AND d.local_date = c.local_date),
              (SELECT string_agg(concat_ws(',', a.assignment_id, a.derivation_state,
                                           encode(a.derivation_hash, 'hex'), a.derivation_version),
                                 '/' ORDER BY a.assignment_id)
               FROM attendance_day_assignments a
               WHERE a.person_id = c.person_id AND a.local_date = c.local_date),
              (SELECT string_agg(concat_ws(',', p.assignment_id, p.status, p.version), '/'
                                 ORDER BY p.assignment_id)
               FROM attendance_approvals p
               WHERE p.person_id = c.person_id AND p.local_date = c.local_date),
              (SELECT string_agg(concat_ws(',', r.id, r.physical_generation), '/' ORDER BY r.id)
               FROM attendance_recompute_requests r
               WHERE r.person_id = c.person_id AND r.local_date = c.local_date
                 AND r.processed_at IS NULL),
              -- Review L2: the dry run reads the window around the date (c-1..c+1).
              (SELECT string_agg(e.id::text || ':' || e.xmin::text, '/' ORDER BY e.id)
               FROM attendance_events e
               WHERE e.person_id = c.person_id
                 AND e.local_date BETWEEN c.local_date - 1 AND c.local_date + 1),
              (SELECT string_agg(t.id::text || ':' || t.xmin::text, '/' ORDER BY t.id)
               FROM timed_sessions t
               WHERE t.person_id = c.person_id
                 AND t.local_date BETWEEN c.local_date - 1 AND c.local_date + 1),
              (SELECT string_agg(n.local_date::text || ':' || n.xmin::text, '/' ORDER BY n.local_date)
               FROM attendance_days n
               WHERE n.person_id = c.person_id
                 AND n.local_date BETWEEN c.local_date - 1 AND c.local_date + 1),
              (SELECT string_agg(concat_ws(',', x.id, x.status, x.version), '/' ORDER BY x.id)
               FROM attendance_exceptions x
               WHERE x.person_id = c.person_id
                 AND (x.local_date = c.local_date OR x.derivation_owner_date = c.local_date))
            ), '|' ORDER BY c.person_id, c.local_date) AS f
            FROM c`
        )[0]?.f
      : '';
    return createHash('sha256')
      .update(
        canonicalJson({
          v: 1,
          policyId,
          today: eligible.today,
          targets: eligible.targets.map((t) => `${t.level}:${t.targetId}`),
          global,
          days: rows ?? '',
        }),
      )
      .digest();
  }

  /**
   * The dry run: the proposed revision inside a savepoint, every candidate derived in memory with
   * the consumer's own code and compared with the stored results; the savepoint is rolled back.
   */
  private async dryRun(
    tx: Tx,
    auth: AuthContext,
    input: AttendanceRecalculationProposal,
    eligible: Eligible,
    candidates: readonly PersonDay[],
  ): Promise<AttendanceRecalculationCounts> {
    const counts = {
      affectedPersonDays: candidates.length,
      changedPersonDays: 0,
      changedAssignmentDays: 0,
      approvalsInvalidated: { approved: 0, rejected: 0 },
      exceptionsRaised: 0,
      exceptionsSuperseded: 0,
    };
    if (candidates.length === 0) return counts;
    const persons = candidates.map((d) => d.personId);
    const dates = candidates.map((d) => d.date);
    const days = await tx.$queryRaw<
      { person_id: string; local_date: Date; state: string; hash: string | null }[]
    >`
      SELECT d.person_id, d.local_date, d.derivation_state::text AS state,
             encode(d.derivation_hash, 'hex') AS hash
      FROM attendance_days d
      JOIN unnest(${persons}::uuid[], ${dates}::date[]) AS c(person_id, local_date)
        ON d.person_id = c.person_id AND d.local_date = c.local_date`;
    const assignmentDays = await tx.$queryRaw<
      {
        person_id: string;
        local_date: Date;
        assignment_id: string;
        state: string;
        hash: string | null;
        approval: string | null;
        approval_hash: string | null;
      }[]
    >`
      SELECT a.person_id, a.local_date, a.assignment_id, a.derivation_state::text AS state,
             encode(a.derivation_hash, 'hex') AS hash, p.status::text AS approval,
             encode(p.derivation_hash, 'hex') AS approval_hash
      FROM attendance_day_assignments a
      JOIN unnest(${persons}::uuid[], ${dates}::date[]) AS c(person_id, local_date)
        ON a.person_id = c.person_id AND a.local_date = c.local_date
      LEFT JOIN attendance_approvals p ON p.person_id = a.person_id
        AND p.local_date = a.local_date AND p.assignment_id = a.assignment_id`;
    const exceptions = await tx.$queryRaw<
      {
        person_id: string;
        local_date: Date;
        owner_date: Date | null;
        type: string;
        status: string;
        dedupe_key: string;
      }[]
    >`
      SELECT x.person_id, x.local_date, x.derivation_owner_date AS owner_date, x.type::text AS type,
             x.status::text AS status, x.dedupe_key
      FROM attendance_exceptions x
      JOIN unnest(${persons}::uuid[], ${dates}::date[]) AS c(person_id, local_date)
        ON x.person_id = c.person_id
       AND (x.local_date = c.local_date OR x.derivation_owner_date = c.local_date)
      WHERE x.status IN ('OPEN', 'RESOLVED', 'DISMISSED')`;
    const dayOf = new Map(days.map((d) => [`${d.person_id}|${fromDbDate(d.local_date)}`, d]));
    const adOf = new Map<string, typeof assignmentDays>();
    for (const a of assignmentDays) {
      const k = `${a.person_id}|${fromDbDate(a.local_date)}`;
      adOf.set(k, [...(adOf.get(k) ?? []), a]);
    }

    await tx.$executeRawUnsafe('SAVEPOINT attendance_recalculation_preview');
    try {
      await this.insertRevision(tx, auth, input, eligible.latestRevision, this.clock.now());
      // One snapshot and no write between the windows: their date-independent reads are shared.
      // While `cache` is live, NOTHING may be written in this transaction (a write would not be
      // seen by later windows that reuse a cached read). Write only before creating it.
      const cache = await windowReadCache(tx);
      for (const c of candidates) {
        const k = key(c);
        const loaded = await loadWindow(tx, c.personId, c.date, cache);
        const materialized = loaded.owners.filter(
          (d) =>
            d === c.date ||
            loaded.storedDayStates.has(d) ||
            loaded.sessions.some((s) => s.ownerDate === d),
        );
        const result = deriveWindow(
          { ...loaded, owners: materialized },
          loaded.existingAssignmentDays,
        );
        const owner = result.owners.find((o) => o.date === c.date);
        const stored = dayOf.get(k);
        const newHash = owner?.hash ? owner.hash.toString('hex') : null;
        let changed = !stored || stored.state !== owner?.state || stored.hash !== newHash;

        const fresh = new Map(
          result.assignmentDays
            .filter((r) => r.date === c.date)
            .map((r) => [r.assignmentId, r] as const),
        );
        const old = adOf.get(k) ?? [];
        const ids = new Set([...fresh.keys(), ...old.map((a) => a.assignment_id)]);
        for (const id of ids) {
          const f = fresh.get(id);
          const o = old.find((a) => a.assignment_id === id);
          const fHash = f?.hash ? f.hash.toString('hex') : null;
          if (!f || !o || f.state !== o.state || fHash !== o.hash) {
            counts.changedAssignmentDays += 1;
            changed = true;
          }
          if (o && (o.approval === 'APPROVED' || o.approval === 'REJECTED')) {
            const keeps = f !== undefined && f.state === 'FULL' && fHash === o.approval_hash;
            if (!keeps) {
              if (o.approval === 'APPROVED') counts.approvalsInvalidated.approved += 1;
              else counts.approvalsInvalidated.rejected += 1;
            }
          }
        }
        if (changed) counts.changedPersonDays += 1;

        // Exceptions (derivation.ts semantics): owner-day types for a FULL owner day; segment
        // types for an evaluated date. Raised: a dedupe key with no OPEN/RESOLVED/DISMISSED row.
        const mine = exceptions.filter((x) => x.person_id === c.personId);
        const existing = new Set(mine.map((x) => x.dedupe_key));
        const open = (types: Set<string>, match: (x: (typeof mine)[number]) => boolean) =>
          mine.filter((x) => x.status === 'OPEN' && types.has(x.type) && match(x));
        if (owner && owner.state !== 'UNDERIVABLE') {
          const keep = new Set(owner.exceptions.map((e) => e.dedupe));
          counts.exceptionsRaised += owner.exceptions.filter((e) => !existing.has(e.dedupe)).length;
          counts.exceptionsSuperseded += open(
            OWNER_TYPES,
            (x) => x.owner_date !== null && fromDbDate(x.owner_date) === c.date,
          ).filter((x) => !keep.has(x.dedupe_key)).length;
        }
        if (result.segmentExceptionDates.includes(c.date)) {
          const segs = result.segmentExceptions.filter((e) => e.localDate === c.date);
          const keep = new Set(segs.map((e) => e.dedupe));
          counts.exceptionsRaised += segs.filter((e) => !existing.has(e.dedupe)).length;
          counts.exceptionsSuperseded += open(
            SEGMENT_TYPES,
            (x) => fromDbDate(x.local_date) === c.date,
          ).filter((x) => !keep.has(x.dedupe_key)).length;
        }
      }
    } finally {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT attendance_recalculation_preview');
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT attendance_recalculation_preview');
    }
    return attendanceRecalculationCountsSchema.parse(counts);
  }

  /** Closes the latest revision the day before and inserts the next one (the database guards). */
  private async insertRevision(
    tx: Tx,
    auth: AuthContext,
    input: AttendanceRecalculationProposal,
    latestRevision: number,
    now: Date,
  ): Promise<string> {
    const id = uuid7();
    await tx.$executeRaw`
      UPDATE attendance_policy_revisions
      SET effective_to = ${toDbDate(previousDate(input.effectiveFrom))}::date
      WHERE policy_id = ${input.policyId}::uuid AND revision = ${latestRevision}`;
    await tx.$executeRaw`
      INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode,
                                               rules, reason, created_by_id, created_at,
                                               correlation_id)
      VALUES (${id}::uuid, ${input.policyId}::uuid, ${latestRevision + 1},
              ${toDbDate(input.effectiveFrom)}::date, ${input.mode}::attendance_mode,
              ${JSON.stringify(input.rules)}::jsonb, ${redactFreeText(input.reason)},
              ${auth.user.id}::uuid, ${now}::timestamptz,
              ${getRequestContext()?.correlationId ?? null})`;
    return id;
  }

  // -------------------------------------------------------------------------------------------
  // Token
  // -------------------------------------------------------------------------------------------

  private mac(
    auth: AuthContext,
    input: AttendanceRecalculationProposal,
    today: string,
    fingerprint: Buffer,
    counts: AttendanceRecalculationCounts,
    expiresAt: number,
  ): string {
    return createHmac('sha256', this.tokenKey)
      .update(
        canonicalJson({
          v: 1,
          user: auth.user.id,
          policyId: input.policyId,
          version: input.version,
          effectiveFrom: input.effectiveFrom,
          mode: input.mode,
          rules: input.rules,
          reason: input.reason,
          today,
          expiresAt,
          fingerprint: fingerprint.toString('hex'),
          counts,
        }),
      )
      .digest('base64url');
  }

  private token(
    auth: AuthContext,
    input: AttendanceRecalculationProposal,
    today: string,
    fingerprint: Buffer,
    counts: AttendanceRecalculationCounts,
    expiresAt: Date,
  ): string {
    const at = Math.floor(expiresAt.getTime() / 1000);
    return `rc1.${at}.${this.mac(auth, input, today, fingerprint, counts, at)}`;
  }

  private verifyToken(
    auth: AuthContext,
    input: AttendanceRecalculationCommit,
    today: string,
    fingerprint: Buffer,
  ): void {
    const [version, at, mac] = input.previewToken.split('.');
    const expiresAt = Number(at);
    if (version !== 'rc1' || !mac || !Number.isSafeInteger(expiresAt)) {
      throw this.stale(input, 'token');
    }
    if (this.clock.now().getTime() > expiresAt * 1000) throw this.stale(input, 'expired');
    const proposal: AttendanceRecalculationProposal = {
      policyId: input.policyId,
      version: input.version,
      effectiveFrom: input.effectiveFrom,
      mode: input.mode,
      rules: input.rules,
      reason: input.reason,
    };
    const expected = Buffer.from(
      this.mac(auth, proposal, today, fingerprint, input.counts, expiresAt),
    );
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw this.stale(input, 'changed');
    }
  }

  private stale(input: { policyId: string; effectiveFrom: string }, cause: string): AccessRefusal {
    return new AccessRefusal(
      'RECALCULATION_PREVIEW_STALE',
      cause === 'expired'
        ? 'The preview has expired. Nothing was changed; preview the recalculation again.'
        : 'The policy, the affected attendance or its decisions changed since the preview. Nothing was changed; preview the recalculation again.',
      {
        action: 'attendance.recalculation.preview_stale',
        subject: { type: 'attendance_policy', id: input.policyId },
        details: { effectiveFrom: input.effectiveFrom, cause },
      },
    );
  }
}

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function flat(counts: AttendanceRecalculationCounts): Record<string, number> {
  return {
    affectedPersonDays: counts.affectedPersonDays,
    changedPersonDays: counts.changedPersonDays,
    changedAssignmentDays: counts.changedAssignmentDays,
    approvalsInvalidatedApproved: counts.approvalsInvalidated.approved,
    approvalsInvalidatedRejected: counts.approvalsInvalidated.rejected,
    exceptionsRaised: counts.exceptionsRaised,
    exceptionsSuperseded: counts.exceptionsSuperseded,
  };
}

function toDto(r: RecalculationRow): AttendanceRecalculation {
  return attendanceRecalculationSchema.parse({
    id: r.id,
    policyId: r.policy_id,
    revisionId: r.revision_id,
    revision: r.revision,
    effectiveFrom: fromDbDate(r.effective_from),
    committedOn: fromDbDate(r.committed_on),
    reason: r.reason,
    createdById: r.created_by_id,
    createdAt: r.created_at.toISOString(),
    previewed: r.previewed,
    requestedPersonDays: r.affected_person_days,
    pendingPersonDays: r.pending,
  });
}
