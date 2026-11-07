import { Injectable } from '@nestjs/common';
import {
  type ArchiveRecordRequest,
  type CreateQualificationRequest,
  ELIGIBILITY_EXPIRING_DAYS,
  type EligibilityItem,
  type EligibilityResponse,
  type EligibilityState,
  type PersonQualification,
  personQualificationSchema,
  type QualificationListQuery,
  type QualificationListResponse,
  type QualificationVerification,
  type UpdateQualificationRequest,
  type VerifyQualificationRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, toDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { type PersonRow, PeopleService } from '../workforce/people.service.js';
import { assignmentCoveredSql, reaches } from '../workforce/scope-coverage.js';
import {
  type DocumentAccess,
  documentAccess,
  documentVisibleSql,
  personReachSql,
} from './document-access.js';
import {
  addDays,
  assertDecisionOrder,
  DocumentsService,
  expiryState,
} from './documents.service.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND = 'No qualification with this ID.';
const PERSON_NOT_FOUND = 'No person with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
const FORBIDDEN = 'You do not have permission to perform this action.';

const QUALIFICATION_INCLUDE = {
  qualificationType: { select: { id: true, name: true, status: true } },
} as const;
type QualificationRow = Prisma.PersonQualificationGetPayload<{
  include: typeof QUALIFICATION_INCLUDE;
}>;

interface VerificationRow {
  id: string;
  qualification_id: string;
  qualification_version: number;
  decision: 'VERIFIED' | 'REJECTED' | 'REVOKED';
  method: QualificationVerification['method'];
  expires_on_at_decision: Date | null;
  note: string | null;
  decided_by_id: string;
  decided_at: Date;
  evidence: string[];
}

/**
 * Qualifications, their verification and derived eligibility (Phase 2, Batch 2.10;
 * API-CONTRACTS §8, ARCHITECTURE §10, decisions D4, P27, P44).
 *
 * - A qualification is versioned: every correction or archive creates the next version and an
 *   append-only revision. A verification decides ONE exact version (database composite key),
 *   so a correction needs a fresh verification; earlier decisions stay attached to earlier
 *   versions with their evidence and the expiry recorded at decision time.
 * - Reads: `documents.read` covering the Person (organization, program or supervisor scope;
 *   `workforce.read_minors` for age-protected Persons). Changes: `documents.manage`;
 *   decisions: `documents.verify`, never by the record's creator or the author of the decided
 *   version, never by the Person (`403`, audited `access.escalation_blocked` /
 *   `self_verification`; database triggers enforce the same).
 * - Evidence: exact document versions of the SAME Person (composite foreign keys) that the
 *   verifier can see; an invisible or foreign version is refused exactly like a missing one.
 * - Eligibility is derived for display only; Phase 2 makes no eligibility decisions and stores
 *   no assessments (P44).
 *
 * Lock order: access-control lock → idempotency key → persons → qualifications → document
 * versions (evidence).
 */
@Injectable()
export class QualificationsService {
  constructor(
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly documents: DocumentsService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
  ) {}

  list(
    auth: AuthContext,
    personId: string,
    query: QualificationListQuery,
  ): Promise<QualificationListResponse> {
    return this.read(auth, async (tx, access, today) => {
      await this.visiblePerson(tx, access, personId, today);
      const rows = await tx.personQualification.findMany({
        where: { personId, ...(query.status ? { status: query.status } : {}) },
        include: QUALIFICATION_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 200,
      });
      return { items: await this.render(tx, rows, today, access) };
    });
  }

  create(
    auth: AuthContext,
    personId: string,
    input: CreateQualificationRequest,
    key: string | null,
  ): Promise<IdempotentResult<PersonQualification>> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const result = await this.idempotency.run(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /people/${personId}/qualifications`,
            body: input,
          },
          (b) => personQualificationSchema.parse(b),
          async () => {
            const access = await documentAccess(this.authz, tx, auth, grants);
            const today = await this.people.today(tx);
            const person = await this.visiblePerson(tx, access, personId, today, 'update');
            await this.assertCovers(
              tx,
              access.manage,
              access,
              person.id,
              today,
              'documents.manage',
            );
            if (person.status === 'MERGED') {
              throw new AccessRefusal('CONFLICT', 'A merged person cannot be changed.');
            }
            const types = await tx.$queryRaw<
              { status: string; requires_expiry: boolean; default_validity_months: number | null }[]
            >`
              SELECT status::text AS status, requires_expiry, default_validity_months
              FROM qualification_types WHERE id = ${input.qualificationTypeId}::uuid FOR SHARE`;
            const type = types[0];
            if (!type || type.status !== 'ACTIVE') {
              throw invalid('qualificationTypeId', 'must be an active qualification type');
            }
            // A type's default validity fills in a missing expiry from the issue date.
            const expiresOn =
              input.expiresOn ??
              (type.default_validity_months !== null && input.issuedOn
                ? addMonths(input.issuedOn, type.default_validity_months)
                : undefined);
            if (type.requires_expiry && !expiresOn) {
              throw invalid('expiresOn', 'is required for this qualification type');
            }
            const row = await tx.personQualification.create({
              data: {
                personId,
                qualificationTypeId: input.qualificationTypeId,
                issuer: input.issuer ?? null,
                issuedOn: input.issuedOn ? toDbDate(input.issuedOn) : null,
                expiresOn: expiresOn ? toDbDate(expiresOn) : null,
                createdById: auth.user.id,
                updatedById: auth.user.id,
              },
              include: QUALIFICATION_INCLUDE,
            });
            await this.revise(tx, auth, row, 'created');
            await this.record(tx, auth, 'added', row, {
              qualificationTypeId: row.qualificationTypeId,
            });
            const [rendered] = await this.render(tx, [row], today, access);
            if (!rendered) throw new Error('qualification disappeared inside its transaction');
            return { status: 201, body: rendered };
          },
        );
        if (result.replayed) {
          // Security review M2: a stored response is replayed only while still visible.
          const access = await documentAccess(this.authz, tx, auth, grants);
          await this.visiblePerson(tx, access, personId, await this.people.today(tx));
        }
        return result;
      },
      { lock: 'shared' },
    );
  }

  update(
    auth: AuthContext,
    id: string,
    input: UpdateQualificationRequest,
  ): Promise<PersonQualification> {
    return this.change(auth, id, input.version, async (tx, row, today, access) => {
      const current = {
        issuer: row.issuer,
        issuedOn: row.issuedOn ? fromDbDate(row.issuedOn) : null,
        expiresOn: row.expiresOn ? fromDbDate(row.expiresOn) : null,
      };
      const next = {
        issuer: input.issuer !== undefined ? input.issuer : current.issuer,
        issuedOn: input.issuedOn !== undefined ? input.issuedOn : current.issuedOn,
        expiresOn: input.expiresOn !== undefined ? input.expiresOn : current.expiresOn,
      };
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
        (k) => next[k] !== current[k],
      );
      if (changed.length === 0) {
        const [rendered] = await this.render(tx, [row], today, access);
        if (!rendered) throw new Error('qualification disappeared');
        return rendered;
      }
      if (next.issuedOn && next.expiresOn && next.expiresOn < next.issuedOn) {
        throw invalid('expiresOn', 'must not be before the issue date');
      }
      const type = await tx.qualificationType.findUniqueOrThrow({
        where: { id: row.qualificationTypeId },
      });
      if (type.requiresExpiry && !next.expiresOn) {
        throw invalid('expiresOn', 'is required for this qualification type');
      }
      const updated = await tx.personQualification.update({
        where: { id: row.id },
        data: {
          issuer: next.issuer,
          issuedOn: next.issuedOn ? toDbDate(next.issuedOn) : null,
          expiresOn: next.expiresOn ? toDbDate(next.expiresOn) : null,
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
        include: QUALIFICATION_INCLUDE,
      });
      await this.revise(tx, auth, updated, 'corrected');
      await this.record(tx, auth, 'updated', updated, { changedFields: changed }, input.reason);
      const [rendered] = await this.render(tx, [updated], today, access);
      if (!rendered) throw new Error('qualification disappeared');
      return rendered;
    });
  }

  archive(
    auth: AuthContext,
    id: string,
    input: ArchiveRecordRequest,
  ): Promise<PersonQualification> {
    return this.change(auth, id, input.version, async (tx, _row, today, access) => {
      const updated = await tx.personQualification.update({
        where: { id },
        data: {
          status: 'ARCHIVED',
          archivedAt: this.clock.now(),
          archivedById: auth.user.id,
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
        include: QUALIFICATION_INCLUDE,
      });
      await this.revise(tx, auth, updated, 'archived');
      await this.record(tx, auth, 'archived', updated, {}, input.reason);
      const [rendered] = await this.render(tx, [updated], today, access);
      if (!rendered) throw new Error('qualification disappeared');
      return rendered;
    });
  }

  verify(
    auth: AuthContext,
    id: string,
    input: VerifyQualificationRequest,
  ): Promise<QualificationVerification> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        const today = await this.people.today(tx);
        const row = await this.lockVisible(tx, access, id, today);
        await this.assertCovers(tx, access.verify, access, row.personId, today, 'documents.verify');
        const revision = await tx.personQualificationRevision.findUnique({
          where: {
            qualificationId_version: { qualificationId: row.id, version: row.version },
          },
        });
        await this.documents.assertNotSelf(
          tx,
          auth,
          row.personId,
          [row.createdById, ...(revision ? [revision.recordedById] : [])],
          { type: 'person_qualification', id: row.id },
        );
        if (row.status !== 'ACTIVE') {
          throw new AccessRefusal('CONFLICT', 'An archived qualification cannot be verified.');
        }
        if (input.qualificationVersion !== row.version) {
          throw new AccessRefusal(
            'CONFLICT',
            'The qualification changed since you reviewed it. Reload it and review the current version.',
          );
        }
        const latest = await tx.qualificationVerification.findFirst({
          where: { qualificationId: row.id, qualificationVersion: row.version },
          orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
        });
        assertDecisionOrder(latest?.decision ?? null, input.decision);
        const visible = await this.documents.visibleEvidence(
          tx,
          access,
          row.personId,
          input.evidenceVersionIds,
          today,
        );
        if (visible.size !== input.evidenceVersionIds.length) {
          throw invalid(
            'evidenceVersionIds',
            "must each be a version of one of this person's active documents that you can see",
          );
        }
        const created = await tx.qualificationVerification.create({
          data: {
            qualificationId: row.id,
            qualificationVersion: row.version,
            personId: row.personId,
            decision: input.decision,
            method: input.method,
            expiresOnAtDecision: row.expiresOn,
            note: input.note ?? null,
            decidedById: auth.user.id,
            decidedAt: this.clock.now(),
          },
        });
        if (input.evidenceVersionIds.length > 0) {
          await tx.qualificationEvidence.createMany({
            data: input.evidenceVersionIds.map((documentVersionId) => ({
              verificationId: created.id,
              documentVersionId,
              personId: row.personId,
            })),
          });
        }
        await this.audit.record(
          {
            action: `workforce.qualification.${VERB[input.decision]}`,
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'person_qualification', id: row.id },
            details: {
              personId: row.personId,
              qualificationVersion: row.version,
              method: input.method,
              evidenceVersionIds: input.evidenceVersionIds,
            },
          },
          tx,
        );
        return {
          id: created.id,
          qualificationVersion: created.qualificationVersion,
          decision: created.decision,
          method: created.method,
          evidenceVersionIds: [...input.evidenceVersionIds],
          expiresOnAtDecision: created.expiresOnAtDecision
            ? fromDbDate(created.expiresOnAtDecision)
            : null,
          note: created.note,
          decidedById: created.decidedById,
          decidedAt: created.decidedAt.toISOString(),
        };
      },
      { lock: 'shared' },
    );
  }

  /**
   * `GET /people/:id/eligibility` (derived, display only). Requirements that are current or
   * upcoming and match one of the Person's current or upcoming assignments the caller can see
   * (program, position, engagement kind; overlapping dates). State per requirement, from the
   * Person's active qualifications of the type, best first: MET, EXPIRING_SOON (verified,
   * expiring within 30 days), UNVERIFIED (no standing verification of the current version),
   * EXPIRED, MISSING (none).
   */
  eligibility(auth: AuthContext, personId: string): Promise<EligibilityResponse> {
    return this.read(auth, async (tx, access, today) => {
      await this.visiblePerson(tx, access, personId, today);
      const matches = await tx.$queryRaw<
        { requirement_id: string; type_id: string; type_name: string; assignment_id: string }[]
      >`
        SELECT r.id AS requirement_id, t.id AS type_id, t.name::text AS type_name,
               a.id AS assignment_id
        FROM eligibility_requirements r
        JOIN qualification_types t ON t.id = r.qualification_type_id
        JOIN assignments a ON a.person_id = ${personId}::uuid AND a.status = 'ACTIVE'
          AND (a.end_date IS NULL OR a.end_date >= ${today}::date)
        JOIN engagements e ON e.id = a.engagement_id
        WHERE (r.end_date IS NULL OR r.end_date >= ${today}::date)
          AND r.start_date <= coalesce(a.end_date, 'infinity'::date)
          AND coalesce(r.end_date, 'infinity'::date) >= a.start_date
          AND (r.program_id IS NULL OR r.program_id = a.program_id)
          AND (r.position_id IS NULL OR r.position_id = a.position_id)
          AND (r.engagement_kind IS NULL OR r.engagement_kind = e.kind)
          AND ${assignmentCoveredSql(access.read, 'a', today)}
        ORDER BY t.name ASC, r.id ASC, a.id ASC`;
      const qualifications = await tx.$queryRaw<
        {
          id: string;
          type_id: string;
          expires_on: Date | null;
          decision: 'VERIFIED' | 'REJECTED' | 'REVOKED' | null;
          verification_id: string | null;
        }[]
      >`
        SELECT q.id, q.qualification_type_id AS type_id, q.expires_on, lv.decision, lv.id AS verification_id
        FROM person_qualifications q
        LEFT JOIN LATERAL (
          SELECT v.id, v.decision FROM qualification_verifications v
          WHERE v.qualification_id = q.id AND v.qualification_version = q.version
          ORDER BY v.decided_at DESC, v.id DESC LIMIT 1) lv ON TRUE
        WHERE q.person_id = ${personId}::uuid AND q.status = 'ACTIVE'`;
      const byRequirement = new Map<string, EligibilityItem>();
      for (const m of matches) {
        const existing = byRequirement.get(m.requirement_id);
        if (existing) {
          if (!existing.assignmentIds.includes(m.assignment_id)) {
            existing.assignmentIds.push(m.assignment_id);
          }
          continue;
        }
        const best = bestQualification(
          qualifications.filter((q) => q.type_id === m.type_id),
          today,
        );
        byRequirement.set(m.requirement_id, {
          requirementId: m.requirement_id,
          qualificationType: { id: m.type_id, name: m.type_name },
          assignmentIds: [m.assignment_id],
          state: best?.state ?? 'MISSING',
          qualificationId: best?.id ?? null,
          verificationId: best?.verificationId ?? null,
          expiresOn: best?.expiresOn ?? null,
        });
      }
      return { personId, asOf: today, derived: true, items: [...byRequirement.values()] };
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private read<T>(
    auth: AuthContext,
    work: (tx: Tx, access: DocumentAccess, today: string) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        if (!reaches(access.read)) {
          throw new AccessRefusal('FORBIDDEN', FORBIDDEN, {
            action: 'access.denied',
            details: { required: ['documents.read'], where: 'qualifications' },
          });
        }
        return work(tx, access, await this.people.today(tx));
      },
      { lock: 'shared' },
    );
  }

  /** A correction or archive: Person and qualification locked, `documents.manage` covering. */
  private change<T>(
    auth: AuthContext,
    id: string,
    version: number,
    work: (tx: Tx, row: QualificationRow, today: string, access: DocumentAccess) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        const today = await this.people.today(tx);
        const row = await this.lockVisible(tx, access, id, today);
        await this.assertCovers(tx, access.manage, access, row.personId, today, 'documents.manage');
        if (row.version !== version) throw new AccessRefusal('CONFLICT', STALE);
        if (row.status === 'ARCHIVED') {
          throw new AccessRefusal('CONFLICT', 'An archived qualification cannot be changed.');
        }
        return work(tx, row, today, access);
      },
      { lock: 'shared' },
    );
  }

  /** Lock the Person, then the qualification (lock order); visible to the reader or `404`. */
  private async lockVisible(
    tx: Tx,
    access: DocumentAccess,
    id: string,
    today: string,
  ): Promise<QualificationRow> {
    const owner = await tx.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM person_qualifications WHERE id = ${id}::uuid`;
    const personId = owner[0]?.person_id;
    if (!personId) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    try {
      await this.visiblePerson(tx, access, personId, today, 'update');
    } catch (error) {
      if (error instanceof AccessRefusal && error.code === 'NOT_FOUND') {
        throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
      }
      throw error;
    }
    await tx.$queryRaw`SELECT id FROM person_qualifications WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.personQualification.findUniqueOrThrow({
      where: { id },
      include: QUALIFICATION_INCLUDE,
    });
  }

  private async visiblePerson(
    tx: Tx,
    access: DocumentAccess,
    personId: string,
    today: string,
    lock?: 'update' | 'share',
  ): Promise<PersonRow> {
    const person = await this.people.loadPerson(tx, personId, today, lock);
    if (!person) throw new AccessRefusal('NOT_FOUND', PERSON_NOT_FOUND);
    const ok = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${personReachSql(access.read, access.minors, Prisma.sql`${personId}::uuid`, today)} AS ok`;
    if (ok[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', PERSON_NOT_FOUND);
    return person;
  }

  private async assertCovers(
    tx: Tx,
    c: DocumentAccess['manage'],
    access: DocumentAccess,
    personId: string,
    today: string,
    permission: 'documents.manage' | 'documents.verify',
  ): Promise<void> {
    const ok = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${personReachSql(c, access.minors, Prisma.sql`${personId}::uuid`, today)} AS ok`;
    if (ok[0]?.ok !== true) {
      throw new AccessRefusal('FORBIDDEN', FORBIDDEN, {
        action: 'access.denied',
        details: { required: [permission], where: 'qualification' },
      });
    }
  }

  private async revise(
    tx: Tx,
    auth: AuthContext,
    row: QualificationRow,
    changeKind: 'created' | 'corrected' | 'archived',
  ): Promise<void> {
    await tx.personQualificationRevision.create({
      data: {
        qualificationId: row.id,
        personId: row.personId,
        version: row.version,
        changeKind,
        issuer: row.issuer,
        issuedOn: row.issuedOn,
        expiresOn: row.expiresOn,
        status: row.status,
        recordedById: auth.user.id,
        recordedAt: this.clock.now(),
      },
    });
  }

  private record(
    tx: Tx,
    auth: AuthContext,
    verb: 'added' | 'updated' | 'archived',
    row: QualificationRow,
    details: Record<string, unknown>,
    reason?: string,
  ): Promise<unknown> {
    return this.audit.record(
      {
        action: `workforce.qualification.${verb}`,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'person_qualification', id: row.id },
        details: { personId: row.personId, version: row.version, ...details },
        ...(reason ? { reason } : {}),
      },
      tx,
    );
  }

  private async render(
    tx: Tx,
    rows: readonly QualificationRow[],
    today: string,
    access: DocumentAccess,
  ): Promise<PersonQualification[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const verifications = await tx.$queryRaw<VerificationRow[]>`
      SELECT v.id, v.qualification_id, v.qualification_version, v.decision::text AS decision,
             v.method::text AS method, v.expires_on_at_decision, v.note, v.decided_by_id,
             v.decided_at,
             ARRAY(SELECT e.document_version_id::text FROM qualification_evidence e
                   WHERE e.verification_id = v.id ORDER BY e.document_version_id) AS evidence
      FROM qualification_verifications v
      WHERE v.qualification_id = ANY(${ids}::uuid[])
      ORDER BY v.decided_at DESC, v.id DESC`;
    // Security review L3: evidence is listed only where the reader can see its document.
    const allEvidence = [...new Set(verifications.flatMap((v) => v.evidence))];
    const visible =
      allEvidence.length === 0
        ? new Set<string>()
        : new Set(
            (
              await tx.$queryRaw<{ id: string }[]>`
                SELECT v.id::text AS id FROM workforce_document_versions v
                JOIN workforce_documents d ON d.id = v.document_id
                JOIN document_categories c ON c.id = d.category_id
                WHERE v.id = ANY(${allEvidence}::uuid[])
                  AND ${documentVisibleSql(access, 'd', 'c', today)}`
            ).map((r) => r.id),
          );
    return rows.map((row) => {
      const history = verifications
        .filter((v) => v.qualification_id === row.id)
        .map((v) => toVerification({ ...v, evidence: v.evidence.filter((e) => visible.has(e)) }));
      const expiresOn = row.expiresOn ? fromDbDate(row.expiresOn) : null;
      return {
        id: row.id,
        personId: row.personId,
        qualificationType: row.qualificationType,
        issuer: row.issuer,
        issuedOn: row.issuedOn ? fromDbDate(row.issuedOn) : null,
        expiresOn,
        expiryState: expiryState(expiresOn, today),
        status: row.status,
        version: row.version,
        createdById: row.createdById,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
        currentVerification: history.find((v) => v.qualificationVersion === row.version) ?? null,
        verifications: history,
      };
    });
  }
}

const VERB = { VERIFIED: 'verified', REJECTED: 'rejected', REVOKED: 'revoked' } as const;
const RANK: Record<Exclude<EligibilityState, 'MISSING'>, number> = {
  MET: 0,
  EXPIRING_SOON: 1,
  UNVERIFIED: 2,
  EXPIRED: 3,
};

/** The best standing among a Person's active qualifications of one type. */
export function bestQualification(
  candidates: readonly {
    id: string;
    expires_on: Date | null;
    decision: 'VERIFIED' | 'REJECTED' | 'REVOKED' | null;
    verification_id: string | null;
  }[],
  today: string,
): {
  id: string;
  state: Exclude<EligibilityState, 'MISSING'>;
  expiresOn: string | null;
  verificationId: string | null;
} | null {
  let best: ReturnType<typeof bestQualification> = null;
  for (const q of candidates) {
    const expiresOn = q.expires_on ? fromDbDate(q.expires_on) : null;
    const verified = q.decision === 'VERIFIED';
    const state: Exclude<EligibilityState, 'MISSING'> =
      expiresOn !== null && expiresOn < today
        ? 'EXPIRED'
        : !verified
          ? 'UNVERIFIED'
          : expiresOn !== null && expiresOn <= addDays(today, ELIGIBILITY_EXPIRING_DAYS)
            ? 'EXPIRING_SOON'
            : 'MET';
    if (best === null || RANK[state] < RANK[best.state]) {
      best = { id: q.id, state, expiresOn, verificationId: verified ? q.verification_id : null };
    }
  }
  return best;
}

function toVerification(v: VerificationRow): QualificationVerification {
  return {
    id: v.id,
    qualificationVersion: v.qualification_version,
    decision: v.decision,
    method: v.method,
    evidenceVersionIds: v.evidence,
    expiresOnAtDecision: v.expires_on_at_decision ? fromDbDate(v.expires_on_at_decision) : null,
    note: v.note,
    decidedById: v.decided_by_id,
    decidedAt: v.decided_at.toISOString(),
  };
}

function invalid(path: string, message: string): AccessRefusal {
  return new AccessRefusal('VALIDATION_FAILED', 'The request is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });
}

/** `date` plus whole months; the day is clamped to the month's last day (Jan 31 → Feb 28). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}
