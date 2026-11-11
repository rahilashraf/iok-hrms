import { Injectable } from '@nestjs/common';
import {
  type ConfigListQuery,
  type CreateDocumentCategoryRequest,
  type CreateEligibilityRequirementRequest,
  type CreateQualificationTypeRequest,
  type DocumentCategory,
  type DocumentCategoryListResponse,
  type DocumentOptionsResponse,
  documentCategorySchema,
  type EligibilityRequirement,
  type EligibilityRequirementListQuery,
  type EligibilityRequirementListResponse,
  eligibilityRequirementSchema,
  type EndEligibilityRequirementRequest,
  type QualificationType,
  type QualificationTypeListResponse,
  qualificationTypeSchema,
  type RecordLifecycleRequest,
  type RecordStatus,
  type UpdateDocumentCategoryRequest,
  type UpdateQualificationTypeRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { effectivePhase, fromDbDate, localDate, toDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { OrganizationService } from '../organization/organization.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { coverageFor, nonSelf } from '../workforce/scope-coverage.js';

type Tx = Prisma.TransactionClient;
type Subject = 'document_category' | 'qualification_type' | 'eligibility_requirement';

const STALE = 'The record was changed by someone else. Reload it and try again.';
const LABEL: Record<Subject, string> = {
  document_category: 'document category',
  qualification_type: 'qualification type',
  eligibility_requirement: 'eligibility requirement',
};
/** Table names are constants, never request input. */
const TABLE: Record<Subject, Prisma.Sql> = {
  document_category: Prisma.raw('document_categories'),
  qualification_type: Prisma.raw('qualification_types'),
  eligibility_requirement: Prisma.raw('eligibility_requirements'),
};

interface CategoryRow {
  id: string;
  name: string;
  description: string | null;
  restricted: boolean;
  selfServiceVisibility: 'HIDDEN' | 'VISIBLE';
  programVisible: boolean;
  requiresExpiry: boolean;
  status: RecordStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
interface TypeRow {
  id: string;
  name: string;
  description: string | null;
  defaultValidityMonths: number | null;
  requiresExpiry: boolean;
  status: RecordStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const REQUIREMENT_INCLUDE = {
  qualificationType: { select: { id: true, name: true, status: true } },
  program: { select: { id: true, name: true } },
  position: { select: { id: true, title: true } },
} as const;
type RequirementRow = Prisma.EligibilityRequirementGetPayload<{
  include: typeof REQUIREMENT_INCLUDE;
}>;

/**
 * Document categories, qualification types and eligibility requirements (Phase 2,
 * Batch 2.10; API-CONTRACTS §8). Organization configuration: read with `organization.read`,
 * changed with `organization.manage`, both organization-wide. Nothing is seeded (P26).
 *
 * Every change runs through {@link AccessMutations} (shared access-control lock; session, MFA
 * and `organization.manage` re-read in the transaction), locks the row `FOR UPDATE` and checks
 * its `version`. Records are deactivated (categories, types) or ended (requirements), never
 * deleted (database triggers refuse deletes).
 *
 * A category change that can change who sees existing documents (restricted, self-service
 * visibility, program visibility) names a reason and is audited with the before and after
 * values.
 */
@Injectable()
export class DocumentConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly organization: OrganizationService,
    private readonly clock: Clock,
    private readonly idempotency: IdempotencyService,
    private readonly authz: AuthorizationService,
  ) {}

  /** Active categories and qualification types for pickers (Batch 2.11). */
  async options(auth: AuthContext): Promise<DocumentOptionsResponse> {
    // Review M1 (Batch 2.11): restricted category names only for callers who may read
    // restricted documents or the configuration itself (organization-wide); never through
    // program or supervisor scopes alone (P23).
    const [readRestricted, readConfig] = await Promise.all([
      this.authz.can(auth, 'documents.read_restricted', ORGANIZATION_TARGET),
      this.authz.can(auth, 'organization.read', ORGANIZATION_TARGET),
    ]);
    const showRestricted = readRestricted || readConfig;
    const [categories, types] = await this.prisma.$transaction([
      this.prisma.documentCategory.findMany({
        where: { status: 'ACTIVE', ...(showRestricted ? {} : { restricted: false }) },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          restricted: true,
          programVisible: true,
          requiresExpiry: true,
        },
        take: 500,
      }),
      this.prisma.qualificationType.findMany({
        where: { status: 'ACTIVE' },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, requiresExpiry: true, defaultValidityMonths: true },
        take: 500,
      }),
    ]);
    return { categories, qualificationTypes: types };
  }

  // -------------------------------------------------------------------------
  // Document categories
  // -------------------------------------------------------------------------

  async listCategories(query: ConfigListQuery): Promise<DocumentCategoryListResponse> {
    const { ids, total } = await this.pageIds('document_category', query);
    const rows = await this.prisma.documentCategory.findMany({ where: { id: { in: ids } } });
    return { items: inOrder(ids, rows).map(toCategory), ...pageOf(query, total) };
  }

  async category(id: string): Promise<DocumentCategory> {
    const row = await this.prisma.documentCategory.findUnique({ where: { id } });
    if (!row) throw notFound('document_category');
    return toCategory(row);
  }

  createCategory(
    auth: AuthContext,
    input: CreateDocumentCategoryRequest,
    key: string | null,
  ): Promise<IdempotentResult<DocumentCategory>> {
    return this.created(
      auth,
      key,
      'POST /organization/document-categories',
      input,
      (b) => documentCategorySchema.parse(b),
      async (tx, grants) => {
        if (input.restricted && input.selfServiceVisibility === 'VISIBLE') {
          await this.assertRestrictedAuthority(auth, grants, 'create');
        }
        await this.assertUniqueName(tx, 'document_category', input.name);
        const row = await tx.documentCategory.create({
          data: {
            name: input.name,
            description: input.description ?? null,
            restricted: input.restricted,
            selfServiceVisibility: input.selfServiceVisibility,
            programVisible: input.programVisible,
            requiresExpiry: input.requiresExpiry,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        await this.record(tx, auth, 'document_category', 'created', row.id, {
          name: row.name,
          restricted: row.restricted,
          selfServiceVisibility: row.selfServiceVisibility,
          programVisible: row.programVisible,
          requiresExpiry: row.requiresExpiry,
        });
        return toCategory(row);
      },
    );
  }

  updateCategory(
    auth: AuthContext,
    id: string,
    input: UpdateDocumentCategoryRequest,
  ): Promise<DocumentCategory> {
    return this.write(auth, async (tx, grants) => {
      await this.lockRow(tx, 'document_category', id);
      const row = await tx.documentCategory.findUniqueOrThrow({ where: { id } });
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const current = toCategory(row);
      const changes = diff(current, {
        name: input.name,
        description: input.description,
        restricted: input.restricted,
        selfServiceVisibility: input.selfServiceVisibility,
        programVisible: input.programVisible,
        requiresExpiry: input.requiresExpiry,
      });
      if (Object.keys(changes).length === 0) return current;
      const restricted = changes.restricted ?? current.restricted;
      const programVisible = changes.programVisible ?? current.programVisible;
      if (restricted && programVisible) {
        throw invalid(
          'programVisible',
          'a restricted category cannot be visible to program or supervisor readers',
        );
      }
      // Security review H1: who may see restricted documents is P23 policy. Any change of
      // `restricted`, and any visibility change on a restricted category, needs
      // organization-wide documents.read_restricted (organization.manage alone is not enough;
      // ADMIN holds it but not read_restricted, P12c).
      const accessTouched =
        'restricted' in changes ||
        'selfServiceVisibility' in changes ||
        'programVisible' in changes;
      if (accessTouched && (current.restricted || restricted)) {
        await this.assertRestrictedAuthority(auth, grants, 'update');
      }
      if (changes.name !== undefined) {
        await this.assertUniqueName(tx, 'document_category', changes.name, id);
      }
      const updated = await tx.documentCategory.update({
        where: { id },
        data: { ...changes, updatedById: auth.user.id, version: { increment: 1 } },
      });
      const accessFields = ['restricted', 'selfServiceVisibility', 'programVisible'] as const;
      const accessChanges = Object.fromEntries(
        accessFields
          .filter((f) => f in changes)
          .map((f) => [f, { from: current[f], to: toCategory(updated)[f] }]),
      );
      await this.record(
        tx,
        auth,
        'document_category',
        'updated',
        id,
        {
          changedFields: Object.keys(changes),
          ...(Object.keys(accessChanges).length > 0 ? { accessChanges } : {}),
        },
        input.reason,
      );
      return toCategory(updated);
    });
  }

  setCategoryStatus(
    auth: AuthContext,
    id: string,
    target: RecordStatus,
    input: RecordLifecycleRequest,
  ): Promise<DocumentCategory> {
    return this.write(auth, async (tx) => {
      await this.lockRow(tx, 'document_category', id);
      const row = await tx.documentCategory.findUniqueOrThrow({ where: { id } });
      assertTransition(row, target, input.version, 'document_category');
      const updated = await tx.documentCategory.update({
        where: { id },
        data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
      });
      await this.recordStatus(tx, auth, 'document_category', id, target, input.reason);
      return toCategory(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Qualification types
  // -------------------------------------------------------------------------

  async listTypes(query: ConfigListQuery): Promise<QualificationTypeListResponse> {
    const { ids, total } = await this.pageIds('qualification_type', query);
    const rows = await this.prisma.qualificationType.findMany({ where: { id: { in: ids } } });
    return { items: inOrder(ids, rows).map(toType), ...pageOf(query, total) };
  }

  async type(id: string): Promise<QualificationType> {
    const row = await this.prisma.qualificationType.findUnique({ where: { id } });
    if (!row) throw notFound('qualification_type');
    return toType(row);
  }

  createType(
    auth: AuthContext,
    input: CreateQualificationTypeRequest,
    key: string | null,
  ): Promise<IdempotentResult<QualificationType>> {
    return this.created(
      auth,
      key,
      'POST /organization/qualification-types',
      input,
      (b) => qualificationTypeSchema.parse(b),
      async (tx) => {
        await this.assertUniqueName(tx, 'qualification_type', input.name);
        const row = await tx.qualificationType.create({
          data: {
            name: input.name,
            description: input.description ?? null,
            defaultValidityMonths: input.defaultValidityMonths ?? null,
            requiresExpiry: input.requiresExpiry,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        await this.record(tx, auth, 'qualification_type', 'created', row.id, { name: row.name });
        return toType(row);
      },
    );
  }

  updateType(
    auth: AuthContext,
    id: string,
    input: UpdateQualificationTypeRequest,
  ): Promise<QualificationType> {
    return this.write(auth, async (tx) => {
      await this.lockRow(tx, 'qualification_type', id);
      const row = await tx.qualificationType.findUniqueOrThrow({ where: { id } });
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const current = toType(row);
      const changes = diff(current, {
        name: input.name,
        description: input.description,
        defaultValidityMonths: input.defaultValidityMonths,
        requiresExpiry: input.requiresExpiry,
      });
      if (Object.keys(changes).length === 0) return current;
      if (changes.name !== undefined) {
        await this.assertUniqueName(tx, 'qualification_type', changes.name, id);
      }
      const updated = await tx.qualificationType.update({
        where: { id },
        data: { ...changes, updatedById: auth.user.id, version: { increment: 1 } },
      });
      await this.record(tx, auth, 'qualification_type', 'updated', id, {
        changedFields: Object.keys(changes),
      });
      return toType(updated);
    });
  }

  setTypeStatus(
    auth: AuthContext,
    id: string,
    target: RecordStatus,
    input: RecordLifecycleRequest,
  ): Promise<QualificationType> {
    return this.write(auth, async (tx) => {
      await this.lockRow(tx, 'qualification_type', id);
      const row = await tx.qualificationType.findUniqueOrThrow({ where: { id } });
      assertTransition(row, target, input.version, 'qualification_type');
      if (target === 'INACTIVE') {
        const today = await this.today(tx);
        const open = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM eligibility_requirements
          WHERE qualification_type_id = ${id}::uuid
            AND (end_date IS NULL OR end_date >= ${today}::date)`;
        const n = Number(open[0]?.n ?? 0n);
        if (n > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The qualification type has ${n} current or upcoming eligibility requirement(s). End them first.`,
          );
        }
      }
      const updated = await tx.qualificationType.update({
        where: { id },
        data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
      });
      await this.recordStatus(tx, auth, 'qualification_type', id, target, input.reason);
      return toType(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Eligibility requirements
  // -------------------------------------------------------------------------

  async listRequirements(
    query: EligibilityRequirementListQuery,
  ): Promise<EligibilityRequirementListResponse> {
    const today = await this.today(this.prisma);
    const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.qualificationTypeId) {
      conditions.push(Prisma.sql`r.qualification_type_id = ${query.qualificationTypeId}::uuid`);
    }
    if (query.programId) conditions.push(Prisma.sql`r.program_id = ${query.programId}::uuid`);
    if (query.positionId) conditions.push(Prisma.sql`r.position_id = ${query.positionId}::uuid`);
    if (query.phase === 'UPCOMING') conditions.push(Prisma.sql`r.start_date > ${today}::date`);
    if (query.phase === 'ENDED') conditions.push(Prisma.sql`r.end_date < ${today}::date`);
    if (query.phase === 'CURRENT') {
      conditions.push(Prisma.sql`r.start_date <= ${today}::date
        AND (r.end_date IS NULL OR r.end_date >= ${today}::date)`);
    }
    const where = Prisma.join(conditions, ' AND ');
    const [page, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM eligibility_requirements r WHERE ${where}
        ORDER BY r.start_date DESC, r.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM eligibility_requirements r WHERE ${where}`,
    ]);
    const ids = page.map((r) => r.id);
    const rows = await this.prisma.eligibilityRequirement.findMany({
      where: { id: { in: ids } },
      include: REQUIREMENT_INCLUDE,
    });
    return {
      items: inOrder(ids, rows).map((r) => toRequirement(r, today)),
      ...pageOf(query, Number(counted[0]?.total ?? 0n)),
    };
  }

  async requirement(id: string): Promise<EligibilityRequirement> {
    const row = await this.prisma.eligibilityRequirement.findUnique({
      where: { id },
      include: REQUIREMENT_INCLUDE,
    });
    if (!row) throw notFound('eligibility_requirement');
    return toRequirement(row, await this.today(this.prisma));
  }

  createRequirement(
    auth: AuthContext,
    input: CreateEligibilityRequirementRequest,
    key: string | null,
  ): Promise<IdempotentResult<EligibilityRequirement>> {
    return this.created(
      auth,
      key,
      'POST /organization/eligibility-requirements',
      input,
      (b) => eligibilityRequirementSchema.parse(b),
      async (tx) => {
        // Referenced records are locked (shared) so they cannot be deactivated meanwhile.
        const type = await tx.$queryRaw<{ status: RecordStatus }[]>`
          SELECT status FROM qualification_types WHERE id = ${input.qualificationTypeId}::uuid FOR SHARE`;
        if (type[0]?.status !== 'ACTIVE') {
          throw invalid('qualificationTypeId', 'must be an active qualification type');
        }
        if (input.programId) {
          const p = await tx.$queryRaw<{ status: RecordStatus }[]>`
            SELECT status FROM programs WHERE id = ${input.programId}::uuid FOR SHARE`;
          if (p[0]?.status !== 'ACTIVE') throw invalid('programId', 'must be an active program');
        }
        if (input.positionId) {
          const p = await tx.$queryRaw<{ status: RecordStatus }[]>`
            SELECT status FROM positions WHERE id = ${input.positionId}::uuid FOR SHARE`;
          if (p[0]?.status !== 'ACTIVE') throw invalid('positionId', 'must be an active position');
        }
        // The same requirement may not overlap itself in time.
        const clash = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM eligibility_requirements
          WHERE qualification_type_id = ${input.qualificationTypeId}::uuid
            AND program_id IS NOT DISTINCT FROM ${input.programId ?? null}::uuid
            AND position_id IS NOT DISTINCT FROM ${input.positionId ?? null}::uuid
            AND engagement_kind IS NOT DISTINCT FROM ${input.engagementKind ?? null}::engagement_kind
            AND start_date <= coalesce(${input.endDate ?? null}::date, 'infinity'::date)
            AND coalesce(end_date, 'infinity'::date) >= ${input.startDate}::date
          LIMIT 1 FOR UPDATE`;
        if (clash.length > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            'The same requirement already applies during part of this period.',
          );
        }
        const row = await tx.eligibilityRequirement.create({
          data: {
            qualificationTypeId: input.qualificationTypeId,
            programId: input.programId ?? null,
            positionId: input.positionId ?? null,
            engagementKind: input.engagementKind ?? null,
            startDate: toDbDate(input.startDate),
            endDate: input.endDate ? toDbDate(input.endDate) : null,
            note: input.note ?? null,
            // Batch 3.4A (R11.5): an explicit BLOCKING or ADVISORY choice; no default.
            enforcement: input.enforcement,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
          include: REQUIREMENT_INCLUDE,
        });
        await this.record(tx, auth, 'eligibility_requirement', 'created', row.id, {
          qualificationTypeId: row.qualificationTypeId,
          programId: row.programId,
          positionId: row.positionId,
          engagementKind: row.engagementKind,
          startDate: input.startDate,
          endDate: input.endDate ?? null,
          enforcement: input.enforcement,
        });
        return toRequirement(row, await this.today(tx));
      },
    );
  }

  endRequirement(
    auth: AuthContext,
    id: string,
    input: EndEligibilityRequirementRequest,
  ): Promise<EligibilityRequirement> {
    return this.write(auth, async (tx, grants) => {
      await this.lockRow(tx, 'eligibility_requirement', id);
      const row = await tx.eligibilityRequirement.findUniqueOrThrow({ where: { id } });
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      // Batch 3.4A security review H1 (S43): ending a BLOCKING (or unclassified) requirement
      // weakens safeguarding as much as a downgrade does, so it needs the same Owner-only
      // authority, re-read under the lock.
      if (row.enforcement === 'BLOCKING' || row.enforcement === 'UNCLASSIFIED') {
        const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
          'organization.manage_safeguarding',
        ] as const);
        if (!cov['organization.manage_safeguarding'].org) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'Only the Owner can end a blocking or unclassified safeguarding requirement.',
            {
              action: 'access.denied',
              subject: { type: 'eligibility_requirement', id },
              details: {
                required: ['organization.manage_safeguarding'],
                where: 'eligibility:end_blocking',
              },
            },
          );
        }
      }
      const start = fromDbDate(row.startDate);
      const end = row.endDate ? fromDbDate(row.endDate) : null;
      if (input.endDate < start) throw invalid('endDate', 'must not be before the start date');
      if (end !== null && input.endDate >= end) {
        throw new AccessRefusal('CONFLICT', 'The requirement already ends on or before that date.');
      }
      const updated = await tx.eligibilityRequirement.update({
        where: { id },
        data: {
          endDate: toDbDate(input.endDate),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
        include: REQUIREMENT_INCLUDE,
      });
      await this.audit.record(
        {
          action: 'organization.eligibility_requirement.ended',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'eligibility_requirement', id },
          details: { endDate: input.endDate, previousEndDate: end },
          reason: input.reason,
        },
        tx,
      );
      return toRequirement(updated, await this.today(tx));
    });
  }

  // -------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------

  private created<T>(
    auth: AuthContext,
    key: string | null,
    scope: string,
    body: unknown,
    parseStored: (stored: unknown) => T,
    work: (tx: Tx, grants: readonly EffectiveGrant[]) => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    return this.write(auth, (tx, grants) =>
      this.idempotency.run(
        tx,
        { actorUserId: auth.user.id, key, scope, body },
        parseStored,
        async () => ({ status: 201, body: await work(tx, grants) }),
      ),
    );
  }

  private async write<T>(
    auth: AuthContext,
    work: (tx: Tx, grants: readonly EffectiveGrant[]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.mutations.run(
        auth,
        ['organization.manage'],
        (tx, grants) => work(tx, grants),
        {
          lock: 'shared',
        },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppException('CONFLICT', { detail: 'A record with this name already exists.' });
      }
      throw error;
    }
  }

  /** Organization-wide documents.read_restricted, or `403` (audited). */
  private async assertRestrictedAuthority(
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    operation: 'create' | 'update',
  ): Promise<void> {
    if (
      await this.authz.grantsCover(grants, auth, 'documents.read_restricted', ORGANIZATION_TARGET)
    ) {
      return;
    }
    throw new AccessRefusal(
      'FORBIDDEN',
      'Changing who can see restricted documents requires organization-wide restricted-document access.',
      {
        action: 'access.denied',
        details: {
          required: ['organization.manage', 'documents.read_restricted'],
          where: `document_category:${operation}`,
        },
      },
    );
  }

  private async today(reader: Tx | PrismaService): Promise<string> {
    return localDate(this.clock.now(), await this.organization.timezone(reader));
  }

  private async lockRow(tx: Tx, subject: Subject, id: string): Promise<void> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ${TABLE[subject]} WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) {
      throw new AccessRefusal('NOT_FOUND', `No ${LABEL[subject]} with this ID.`);
    }
  }

  private async assertUniqueName(
    tx: Tx,
    subject: 'document_category' | 'qualification_type',
    name: string,
    excludeId?: string,
  ): Promise<void> {
    const exclude = excludeId ? Prisma.sql`AND id <> ${excludeId}::uuid` : Prisma.empty;
    const clash = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ${TABLE[subject]} WHERE name = ${name}::citext ${exclude} LIMIT 1`;
    if (clash.length > 0) {
      throw new AccessRefusal('CONFLICT', `A ${LABEL[subject]} with this name already exists.`);
    }
  }

  private async pageIds(
    subject: 'document_category' | 'qualification_type',
    query: ConfigListQuery,
  ): Promise<{ ids: string[]; total: number }> {
    const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.status) conditions.push(Prisma.sql`t.status = ${query.status}::record_status`);
    if (query.q) {
      const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conditions.push(Prisma.sql`t.name::text ILIKE ${pattern}`);
    }
    const where = Prisma.join(conditions, ' AND ');
    const [page, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM ${TABLE[subject]} t WHERE ${where}
        ORDER BY t.name ASC, t.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM ${TABLE[subject]} t WHERE ${where}`,
    ]);
    return { ids: page.map((r) => r.id), total: Number(counted[0]?.total ?? 0n) };
  }

  private record(
    tx: Tx,
    auth: AuthContext,
    subject: Subject,
    verb: 'created' | 'updated',
    id: string,
    details: Record<string, unknown>,
    reason?: string,
  ): Promise<unknown> {
    return this.audit.record(
      {
        action: `organization.${subject}.${verb}`,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: subject, id },
        details,
        ...(reason ? { reason } : {}),
      },
      tx,
    );
  }

  private recordStatus(
    tx: Tx,
    auth: AuthContext,
    subject: Subject,
    id: string,
    target: RecordStatus,
    reason: string,
  ): Promise<unknown> {
    return this.audit.record(
      {
        action: `organization.${subject}.${target === 'INACTIVE' ? 'deactivated' : 'reactivated'}`,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: subject, id },
        reason,
      },
      tx,
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notFound(subject: Subject): AppException {
  return new AppException('NOT_FOUND', { detail: `No ${LABEL[subject]} with this ID.` });
}

function invalid(path: string, message: string): AccessRefusal {
  return new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });
}

function assertTransition(
  row: { status: RecordStatus; version: number },
  target: RecordStatus,
  version: number,
  subject: Subject,
): void {
  if (row.version !== version) throw new AccessRefusal('CONFLICT', STALE);
  if (row.status === target) {
    throw new AccessRefusal(
      'CONFLICT',
      `The ${LABEL[subject]} is already ${target === 'ACTIVE' ? 'active' : 'inactive'}.`,
    );
  }
}

function pageOf(query: { page: number; pageSize: number }, total: number) {
  return { page: query.page, pageSize: query.pageSize, total };
}

/** Fields whose requested value differs from the current one (`undefined` = not requested). */
function diff<T extends Record<string, unknown>>(
  current: Record<string, unknown>,
  requested: T,
): Partial<{ [K in keyof T]: Exclude<T[K], undefined> }> {
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(requested)) {
    if (value !== undefined && value !== current[key]) changes[key] = value;
  }
  return changes as Partial<{ [K in keyof T]: Exclude<T[K], undefined> }>;
}

function inOrder<T extends { id: string }>(ids: readonly string[], rows: readonly T[]): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

function toCategory(row: CategoryRow): DocumentCategory {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    restricted: row.restricted,
    selfServiceVisibility: row.selfServiceVisibility,
    programVisible: row.programVisible,
    requiresExpiry: row.requiresExpiry,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toType(row: TypeRow): QualificationType {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultValidityMonths: row.defaultValidityMonths,
    requiresExpiry: row.requiresExpiry,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRequirement(row: RequirementRow, today: string): EligibilityRequirement {
  const startDate = fromDbDate(row.startDate);
  const endDate = row.endDate ? fromDbDate(row.endDate) : null;
  return {
    id: row.id,
    qualificationType: row.qualificationType,
    program: row.program,
    position: row.position,
    engagementKind: row.engagementKind,
    startDate,
    endDate,
    phase: effectivePhase(startDate, endDate, today),
    enforcement: row.enforcement,
    note: row.note,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
