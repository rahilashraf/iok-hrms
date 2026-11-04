import { Injectable } from '@nestjs/common';
import {
  type LegalEmployer,
  type LegalEmployerListResponse,
  type LegalIdentityChangeRequest,
  type Organization,
  type OrganizationReferenceQuery,
  type OrganizationReferenceResponse,
  REFERENCE_LIST_MAX,
  type UpdateLegalEmployerRequest,
  type UpdateOrganizationRequest,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

type Reader = Pick<PrismaService, 'organization'> | Prisma.TransactionClient;

interface OrganizationRow {
  id: string;
  legalName: string;
  displayName: string;
  shortName: string | null;
  timezone: string;
  version: number;
  updatedAt: Date;
}

interface LegalEmployerRow {
  id: string;
  legalName: string;
  operatingName: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  version: number;
  updatedAt: Date;
}

const STALE = 'The record was changed by someone else. Reload it and try again.';

/**
 * The singleton organization, the legal employer and the reference lists (Phase 2, Batch 2.1).
 *
 * Protected legal identity (docs/phase-2/ARCHITECTURE.md §2.5):
 * - ordinary updates (`organization.manage`, ADMIN and OWNER) change only the display and
 *   short names and the employer's operating name; the strict request schemas reject every
 *   protected field;
 * - the two legal names change only through {@link changeOrganizationLegalName} and
 *   {@link changeEmployerLegalName}, which need `organization.manage_identity` (non-delegable:
 *   OWNER only), a typed confirmation and a reason, and set the transaction-local
 *   `iok.allow_legal_identity_change` that the database triggers require;
 * - the time zone, the singleton and the employer status have no route at all (migration only).
 */
@Injectable()
export class OrganizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------------------
  // Organization
  // -------------------------------------------------------------------------

  async get(): Promise<Organization> {
    return toOrganization(await this.organizationRow(this.prisma));
  }

  /** The organization time zone: every effective date is interpreted in it. */
  async timezone(reader: Reader = this.prisma): Promise<string> {
    return (await this.organizationRow(reader)).timezone;
  }

  async update(auth: AuthContext, input: UpdateOrganizationRequest): Promise<Organization> {
    return this.mutations.run(
      auth,
      ['organization.manage'],
      async (tx) => {
        const row = await this.lockOrganization(tx);
        if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        const data: { displayName?: string; shortName?: string | null } = {};
        if (input.displayName !== undefined && input.displayName !== row.displayName) {
          data.displayName = input.displayName;
        }
        if (input.shortName !== undefined && input.shortName !== row.shortName) {
          data.shortName = input.shortName;
        }
        const changedFields = Object.keys(data);
        if (changedFields.length === 0) return toOrganization(row);
        const updated = await tx.organization.update({
          where: { id: row.id },
          data: { ...data, updatedById: auth.user.id, version: { increment: 1 } },
        });
        await this.audit.record(
          {
            action: 'organization.updated',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'organization', id: row.id },
            details: { changedFields },
          },
          tx,
        );
        return toOrganization(updated);
      },
      { lock: 'shared' },
    );
  }

  /** Owner-only (non-delegable permission), typed confirmation, reason; audited old → new. */
  async changeOrganizationLegalName(
    auth: AuthContext,
    input: LegalIdentityChangeRequest,
  ): Promise<Organization> {
    return this.mutations.run(auth, ['organization.manage_identity'], async (tx) => {
      const row = await this.lockOrganization(tx);
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (row.legalName === input.legalName) {
        throw new AccessRefusal('CONFLICT', 'The legal name is already set to this value.');
      }
      const updated = await withLegalIdentityChange(tx, () =>
        tx.organization.update({
          where: { id: row.id },
          data: {
            legalName: input.legalName,
            updatedById: auth.user.id,
            version: { increment: 1 },
          },
        }),
      );
      await this.audit.record(
        {
          action: 'organization.identity_changed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'organization', id: row.id },
          reason: input.reason,
          details: { field: 'legalName', previous: row.legalName, next: input.legalName },
        },
        tx,
      );
      return toOrganization(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Legal employer
  // -------------------------------------------------------------------------

  async listEmployers(): Promise<LegalEmployerListResponse> {
    const rows = await this.prisma.legalEmployer.findMany({
      orderBy: [{ legalName: 'asc' }, { id: 'asc' }],
      select: employerSelect,
    });
    return { legalEmployers: rows.map(toLegalEmployer) };
  }

  async updateEmployer(
    auth: AuthContext,
    id: string,
    input: UpdateLegalEmployerRequest,
  ): Promise<LegalEmployer> {
    return this.mutations.run(
      auth,
      ['organization.manage'],
      async (tx) => {
        const row = await this.lockEmployer(tx, id);
        if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        if (row.operatingName === input.operatingName) return toLegalEmployer(row);
        const updated = await tx.legalEmployer.update({
          where: { id },
          data: {
            operatingName: input.operatingName,
            updatedById: auth.user.id,
            version: { increment: 1 },
          },
          select: employerSelect,
        });
        await this.audit.record(
          {
            action: 'organization.legal_employer.updated',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'legal_employer', id },
            reason: input.reason,
            details: { changedFields: ['operatingName'] },
          },
          tx,
        );
        return toLegalEmployer(updated);
      },
      { lock: 'shared' },
    );
  }

  async changeEmployerLegalName(
    auth: AuthContext,
    id: string,
    input: LegalIdentityChangeRequest,
  ): Promise<LegalEmployer> {
    return this.mutations.run(auth, ['organization.manage_identity'], async (tx) => {
      const row = await this.lockEmployer(tx, id);
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (row.legalName === input.legalName) {
        throw new AccessRefusal('CONFLICT', 'The legal name is already set to this value.');
      }
      const clash = await tx.legalEmployer.findFirst({
        where: { legalName: input.legalName, id: { not: id } },
        select: { id: true },
      });
      if (clash) {
        throw new AccessRefusal('CONFLICT', 'Another legal employer already has this legal name.');
      }
      const updated = await withLegalIdentityChange(tx, () =>
        tx.legalEmployer.update({
          where: { id },
          data: {
            legalName: input.legalName,
            updatedById: auth.user.id,
            version: { increment: 1 },
          },
          select: employerSelect,
        }),
      );
      await this.audit.record(
        {
          action: 'organization.legal_employer.identity_changed',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'legal_employer', id },
          reason: input.reason,
          details: { field: 'legalName', previous: row.legalName, next: input.legalName },
        },
        tx,
      );
      return toLegalEmployer(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Reference lists (pickers)
  // -------------------------------------------------------------------------

  async reference(query: OrganizationReferenceQuery): Promise<OrganizationReferenceResponse> {
    const status = query.status;
    const take = REFERENCE_LIST_MAX;
    const result: OrganizationReferenceResponse = {};
    for (const kind of query.kinds) {
      if (kind === 'programs') {
        const rows = await this.prisma.program.findMany({
          where: { status },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: { id: true, name: true, code: true, status: true },
          take,
        });
        result.programs = rows;
      } else if (kind === 'positions') {
        const rows = await this.prisma.position.findMany({
          where: { status },
          orderBy: [{ title: 'asc' }, { id: 'asc' }],
          select: { id: true, title: true, code: true, status: true },
          take,
        });
        result.positions = rows.map((r) => ({
          id: r.id,
          name: r.title,
          code: r.code,
          status: r.status,
        }));
      } else if (kind === 'workLocations') {
        const rows = await this.prisma.workLocation.findMany({
          where: { status },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: { id: true, name: true, status: true },
          take,
        });
        result.workLocations = rows.map((r) => ({ ...r, code: null }));
      } else {
        const rows = await this.prisma.legalEmployer.findMany({
          where: { status },
          orderBy: [{ legalName: 'asc' }, { id: 'asc' }],
          select: { id: true, legalName: true, status: true },
          take,
        });
        result.legalEmployers = rows.map((r) => ({
          id: r.id,
          name: r.legalName,
          code: null,
          status: r.status,
        }));
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async organizationRow(reader: Reader): Promise<OrganizationRow> {
    const row = await reader.organization.findFirst();
    // The migration seeds the single row and the database refuses its deletion.
    if (!row) throw new AppException('INTERNAL_ERROR', { cause: 'organization row missing' });
    return row;
  }

  private async lockOrganization(tx: Prisma.TransactionClient): Promise<OrganizationRow> {
    await tx.$queryRaw`SELECT id FROM organizations FOR UPDATE`;
    return this.organizationRow(tx);
  }

  private async lockEmployer(tx: Prisma.TransactionClient, id: string): Promise<LegalEmployerRow> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM legal_employers WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) {
      throw new AccessRefusal('NOT_FOUND', 'No legal employer with this ID.');
    }
    return tx.legalEmployer.findUniqueOrThrow({ where: { id }, select: employerSelect });
  }
}

const employerSelect = {
  id: true,
  legalName: true,
  operatingName: true,
  status: true,
  version: true,
  updatedAt: true,
} as const;

/**
 * Run `work` with the transaction-local setting the legal-identity triggers require, and
 * clear it again immediately, so it covers exactly this one update. Never derived from
 * request input: only the Owner identity handlers call this, after authorization.
 */
async function withLegalIdentityChange<T>(
  tx: Prisma.TransactionClient,
  work: () => Promise<T>,
): Promise<T> {
  await tx.$executeRaw`SELECT set_config('iok.allow_legal_identity_change', 'on', true)`;
  const result = await work();
  await tx.$executeRaw`SELECT set_config('iok.allow_legal_identity_change', '', true)`;
  return result;
}

function toOrganization(row: OrganizationRow): Organization {
  return {
    id: row.id,
    legalName: row.legalName,
    displayName: row.displayName,
    shortName: row.shortName,
    timezone: row.timezone,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toLegalEmployer(row: LegalEmployerRow): LegalEmployer {
  return {
    id: row.id,
    legalName: row.legalName,
    operatingName: row.operatingName,
    status: row.status,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}
