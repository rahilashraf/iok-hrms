import { Injectable } from '@nestjs/common';
import {
  positionSchema,
  programSchema,
  programWorkLocationSchema,
  workLocationSchema,
} from '@iok/contracts';
import type {
  CreatePositionRequest,
  CreateProgramRequest,
  CreateWorkLocationRequest,
  EndProgramWorkLocationRequest,
  LinkWorkLocationRequest,
  OrganizationListQuery,
  Position,
  PositionListResponse,
  Program,
  ProgramDetail,
  ProgramListResponse,
  ProgramWorkLocation,
  ProgramWorkLocationListQuery,
  ProgramWorkLocationListResponse,
  RecordLifecycleRequest,
  RecordStatus,
  UpdatePositionRequest,
  UpdateProgramRequest,
  UpdateWorkLocationRequest,
  WorkLocation,
  WorkLocationDetail,
  WorkLocationListResponse,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  DAY_BOUNDARY_RETRY,
  OPEN_WORK_GUARDS,
  withDatabaseGuard,
} from '../common/errors/database-guard.js';
import { effectivePhase, fromDbDate, localDate, toDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { OrganizationService } from './organization.service.js';

type Tx = Prisma.TransactionClient;
type Subject = 'program' | 'position' | 'work_location';

const STALE = 'The record was changed by someone else. Reload it and try again.';
const LABEL: Record<Subject, string> = {
  program: 'program',
  position: 'position',
  work_location: 'work location',
};
/** Table names are constants, never request input. */
const TABLE: Record<Subject, Prisma.Sql> = {
  program: Prisma.raw('programs'),
  position: Prisma.raw('positions'),
  work_location: Prisma.raw('work_locations'),
};

interface ProgramRow {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  operationalStartDate: Date | null;
  operationalEndDate: Date | null;
  status: RecordStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
interface PositionRow {
  id: string;
  title: string;
  code: string | null;
  category: string | null;
  description: string | null;
  status: RecordStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
interface WorkLocationRow {
  id: string;
  name: string;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  province: string | null;
  postalCode: string | null;
  status: RecordStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Programs, positions, work locations and program–work-location links (Phase 2, Batch 2.1).
 *
 * Every mutation runs through {@link AccessMutations} with the access-control lock in SHARED
 * mode: the actor's session, MFA and `organization.manage` are re-checked inside the
 * transaction, and a concurrent revocation of that authority (which takes the lock
 * exclusively) either commits first (the change is refused) or waits for the change.
 *
 * Lock order: program → work location → program–work-location link. Records are deactivated
 * or ended, never deleted. Duplicate names and codes are refused case-insensitively.
 */
@Injectable()
export class StructureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly organization: OrganizationService,
    private readonly clock: Clock,
    private readonly idempotency: IdempotencyService,
  ) {}

  // -------------------------------------------------------------------------
  // Programs
  // -------------------------------------------------------------------------

  async listPrograms(query: OrganizationListQuery): Promise<ProgramListResponse> {
    const { ids, total } = await this.pageIds('program', query, (p) => [
      Prisma.sql`t.name::text ILIKE ${p}`,
      Prisma.sql`t.code::text ILIKE ${p}`,
    ]);
    const rows = await this.prisma.program.findMany({ where: { id: { in: ids } } });
    return {
      items: inOrder(ids, rows).map(toProgram),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async programDetail(id: string): Promise<ProgramDetail> {
    const row = await this.prisma.program.findUnique({ where: { id } });
    if (!row) throw notFound('program');
    return { ...toProgram(row), usage: await this.programUsage(this.prisma, id) };
  }

  async createProgram(
    auth: AuthContext,
    input: CreateProgramRequest,
    key: string | null = null,
  ): Promise<IdempotentResult<Program>> {
    return this.created(
      auth,
      key,
      'POST /organization/programs',
      input,
      (b) => programSchema.parse(b),
      async (tx) => {
        await this.assertUnique(tx, 'program', input.name, input.code ?? null);
        const row = await tx.program.create({
          data: {
            name: input.name,
            code: input.code ?? null,
            description: input.description ?? null,
            operationalStartDate: optionalDate(input.operationalStartDate),
            operationalEndDate: optionalDate(input.operationalEndDate),
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        await this.record(tx, auth, 'program', 'created', row.id, {
          name: row.name,
          code: row.code,
        });
        return toProgram(row);
      },
    );
  }

  async updateProgram(
    auth: AuthContext,
    id: string,
    input: UpdateProgramRequest,
  ): Promise<Program> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'program', id, () =>
        tx.program.findUniqueOrThrow({ where: { id } }),
      );
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const current = toProgram(row);
      const changes = diff(current, {
        name: input.name,
        code: input.code,
        description: input.description,
        operationalStartDate: input.operationalStartDate,
        operationalEndDate: input.operationalEndDate,
      });
      if (Object.keys(changes).length === 0) return current;
      const start =
        changes.operationalStartDate !== undefined
          ? changes.operationalStartDate
          : current.operationalStartDate;
      const end =
        changes.operationalEndDate !== undefined
          ? changes.operationalEndDate
          : current.operationalEndDate;
      if (start && end && end < start) {
        throw new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
          errors: [
            {
              location: 'body',
              path: 'operationalEndDate',
              code: 'custom',
              message: 'must not be before the operational start date',
            },
          ],
        });
      }
      await this.assertUnique(
        tx,
        'program',
        changes.name ?? null,
        changes.code === undefined ? null : changes.code,
        id,
      );
      const updated = await tx.program.update({
        where: { id },
        data: {
          ...('name' in changes ? { name: changes.name } : {}),
          ...('code' in changes ? { code: changes.code } : {}),
          ...('description' in changes ? { description: changes.description } : {}),
          ...('operationalStartDate' in changes
            ? { operationalStartDate: optionalDate(changes.operationalStartDate) }
            : {}),
          ...('operationalEndDate' in changes
            ? { operationalEndDate: optionalDate(changes.operationalEndDate) }
            : {}),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      await this.record(tx, auth, 'program', 'updated', id, {
        changedFields: Object.keys(changes),
      });
      return toProgram(updated);
    });
  }

  async setProgramStatus(
    auth: AuthContext,
    id: string,
    target: RecordStatus,
    input: RecordLifecycleRequest,
  ): Promise<Program> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'program', id, () =>
        tx.program.findUniqueOrThrow({ where: { id } }),
      );
      this.assertTransition(row, target, input.version, 'program');
      if (target === 'INACTIVE') {
        // Phase 3, Batch 3.2 (C3, S27): refused while future duties remain in the program
        // (live in the working copy, or still published). Normally implied by the open
        // assignments below (I6), but checked explicitly so the reason is stated.
        const duties = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM shift_occurrences
          WHERE program_id = ${id}::uuid AND start_at > now()
            AND (status <> 'CANCELLED' OR published_live)`;
        const futureDuties = Number(duties[0]?.n ?? 0n);
        if (futureDuties > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The program has ${futureDuties} future scheduled duty(ies). End the assignments or resolve their schedules first.`,
          );
        }
        const usage = await this.programUsage(tx, id);
        if (
          usage.openWorkLocationLinks > 0 ||
          usage.unrevokedProgramGrants > 0 ||
          usage.currentOrUpcomingAssignments > 0
        ) {
          throw new AccessRefusal(
            'CONFLICT',
            `The program is still in use: ${usage.openWorkLocationLinks} open work-location link(s), ${usage.unrevokedProgramGrants} program-scoped role grant(s) and ${usage.currentOrUpcomingAssignments} current or upcoming assignment(s). End or revoke them first.`,
          );
        }
        // Batch 2.7: current or upcoming oversight designations (informational) also block it.
        const today = await this.today(tx);
        const oversight = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM program_oversight
          WHERE program_id = ${id}::uuid AND status = 'ACTIVE'
            AND (end_date IS NULL OR end_date >= ${today}::date)`;
        const n = Number(oversight[0]?.n ?? 0n);
        if (n > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The program has ${n} current or upcoming oversight designation(s). End or cancel them first.`,
          );
        }
      }
      const updated = await withDatabaseGuard(
        tx.program.update({
          where: { id },
          data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
        }),
        OPEN_WORK_GUARDS.program,
        () => new AccessRefusal('CONFLICT', `The program ${DAY_BOUNDARY_RETRY}`),
      );
      await this.recordStatus(tx, auth, 'program', id, target, input.reason);
      return toProgram(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Positions
  // -------------------------------------------------------------------------

  async listPositions(query: OrganizationListQuery): Promise<PositionListResponse> {
    const { ids, total } = await this.pageIds('position', query, (p) => [
      Prisma.sql`t.title::text ILIKE ${p}`,
      Prisma.sql`t.code::text ILIKE ${p}`,
      Prisma.sql`t.category ILIKE ${p}`,
    ]);
    const rows = await this.prisma.position.findMany({ where: { id: { in: ids } } });
    return {
      items: inOrder(ids, rows).map(toPosition),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async positionDetail(id: string): Promise<Position> {
    const row = await this.prisma.position.findUnique({ where: { id } });
    if (!row) throw notFound('position');
    return toPosition(row);
  }

  async createPosition(
    auth: AuthContext,
    input: CreatePositionRequest,
    key: string | null = null,
  ): Promise<IdempotentResult<Position>> {
    return this.created(
      auth,
      key,
      'POST /organization/positions',
      input,
      (b) => positionSchema.parse(b),
      async (tx) => {
        await this.assertUnique(tx, 'position', input.title, input.code ?? null);
        const row = await tx.position.create({
          data: {
            title: input.title,
            code: input.code ?? null,
            category: input.category ?? null,
            description: input.description ?? null,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        await this.record(tx, auth, 'position', 'created', row.id, {
          title: row.title,
          code: row.code,
        });
        return toPosition(row);
      },
    );
  }

  async updatePosition(
    auth: AuthContext,
    id: string,
    input: UpdatePositionRequest,
  ): Promise<Position> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'position', id, () =>
        tx.position.findUniqueOrThrow({ where: { id } }),
      );
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const current = toPosition(row);
      const changes = diff(current, {
        title: input.title,
        code: input.code,
        category: input.category,
        description: input.description,
      });
      if (Object.keys(changes).length === 0) return current;
      await this.assertUnique(
        tx,
        'position',
        changes.title ?? null,
        changes.code === undefined ? null : changes.code,
        id,
      );
      const updated = await tx.position.update({
        where: { id },
        data: { ...changes, updatedById: auth.user.id, version: { increment: 1 } },
      });
      await this.record(tx, auth, 'position', 'updated', id, {
        changedFields: Object.keys(changes),
      });
      return toPosition(updated);
    });
  }

  async setPositionStatus(
    auth: AuthContext,
    id: string,
    target: RecordStatus,
    input: RecordLifecycleRequest,
  ): Promise<Position> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'position', id, () =>
        tx.position.findUniqueOrThrow({ where: { id } }),
      );
      this.assertTransition(row, target, input.version, 'position');
      if (target === 'INACTIVE') {
        const n = await this.openAssignmentCount(tx, { positionId: id }, await this.today(tx));
        if (n > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The position is still in use: ${n} current or upcoming assignment(s). End them first.`,
          );
        }
      }
      const updated = await withDatabaseGuard(
        tx.position.update({
          where: { id },
          data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
        }),
        OPEN_WORK_GUARDS.position,
        () => new AccessRefusal('CONFLICT', `The position ${DAY_BOUNDARY_RETRY}`),
      );
      await this.recordStatus(tx, auth, 'position', id, target, input.reason);
      return toPosition(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Work locations
  // -------------------------------------------------------------------------

  async listWorkLocations(query: OrganizationListQuery): Promise<WorkLocationListResponse> {
    const { ids, total } = await this.pageIds('work_location', query, (p) => [
      Prisma.sql`t.name::text ILIKE ${p}`,
      Prisma.sql`t.city ILIKE ${p}`,
    ]);
    const rows = await this.prisma.workLocation.findMany({ where: { id: { in: ids } } });
    return {
      items: inOrder(ids, rows).map(toWorkLocation),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async workLocationDetail(id: string): Promise<WorkLocationDetail> {
    const row = await this.prisma.workLocation.findUnique({ where: { id } });
    if (!row) throw notFound('work_location');
    const today = await this.today(this.prisma);
    return {
      ...toWorkLocation(row),
      usage: {
        openProgramLinks: await this.openLinkCount(this.prisma, { workLocationId: id }, today),
        currentOrUpcomingAssignments: await this.openAssignmentCount(
          this.prisma,
          { workLocationId: id },
          today,
        ),
      },
    };
  }

  async createWorkLocation(
    auth: AuthContext,
    input: CreateWorkLocationRequest,
    key: string | null = null,
  ): Promise<IdempotentResult<WorkLocation>> {
    return this.created(
      auth,
      key,
      'POST /organization/work-locations',
      input,
      (b) => workLocationSchema.parse(b),
      async (tx) => {
        await this.assertUnique(tx, 'work_location', input.name, null);
        const row = await tx.workLocation.create({
          data: {
            name: input.name,
            addressLine1: input.addressLine1 ?? null,
            addressLine2: input.addressLine2 ?? null,
            city: input.city ?? null,
            province: input.province ?? null,
            postalCode: input.postalCode ?? null,
            createdById: auth.user.id,
            updatedById: auth.user.id,
          },
        });
        await this.record(tx, auth, 'work_location', 'created', row.id, { name: row.name });
        return toWorkLocation(row);
      },
    );
  }

  async updateWorkLocation(
    auth: AuthContext,
    id: string,
    input: UpdateWorkLocationRequest,
  ): Promise<WorkLocation> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'work_location', id, () =>
        tx.workLocation.findUniqueOrThrow({ where: { id } }),
      );
      if (row.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      const current = toWorkLocation(row);
      const changes = diff(current, {
        name: input.name,
        addressLine1: input.addressLine1,
        addressLine2: input.addressLine2,
        city: input.city,
        province: input.province,
        postalCode: input.postalCode,
      });
      if (Object.keys(changes).length === 0) return current;
      await this.assertUnique(tx, 'work_location', changes.name ?? null, null, id);
      const updated = await tx.workLocation.update({
        where: { id },
        data: { ...changes, updatedById: auth.user.id, version: { increment: 1 } },
      });
      // Address values are not copied into the audit trail: field names only.
      await this.record(tx, auth, 'work_location', 'updated', id, {
        changedFields: Object.keys(changes),
      });
      return toWorkLocation(updated);
    });
  }

  async setWorkLocationStatus(
    auth: AuthContext,
    id: string,
    target: RecordStatus,
    input: RecordLifecycleRequest,
  ): Promise<WorkLocation> {
    return this.write(auth, async (tx) => {
      const row = await this.lockRow(tx, 'work_location', id, () =>
        tx.workLocation.findUniqueOrThrow({ where: { id } }),
      );
      this.assertTransition(row, target, input.version, 'work_location');
      if (target === 'INACTIVE') {
        const today = await this.today(tx);
        const open = await this.openLinkCount(tx, { workLocationId: id }, today);
        const assignments = await this.openAssignmentCount(tx, { workLocationId: id }, today);
        if (open > 0 || assignments > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            `The work location is still in use: ${open} open program link(s) and ${assignments} current or upcoming assignment(s). End them first.`,
          );
        }
      }
      const updated = await withDatabaseGuard(
        tx.workLocation.update({
          where: { id },
          data: { status: target, updatedById: auth.user.id, version: { increment: 1 } },
        }),
        OPEN_WORK_GUARDS.workLocation,
        () => new AccessRefusal('CONFLICT', `The work location ${DAY_BOUNDARY_RETRY}`),
      );
      await this.recordStatus(tx, auth, 'work_location', id, target, input.reason);
      return toWorkLocation(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Program–work-location links
  // -------------------------------------------------------------------------

  async listProgramWorkLocations(
    programId: string,
    query: ProgramWorkLocationListQuery,
  ): Promise<ProgramWorkLocationListResponse> {
    const program = await this.prisma.program.findUnique({
      where: { id: programId },
      select: { id: true },
    });
    if (!program) throw notFound('program');
    const today = await this.today(this.prisma);
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.programWorkLocation.findMany({
        where: { programId },
        include: { workLocation: { select: { id: true, name: true, status: true } } },
        orderBy: [{ startDate: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.programWorkLocation.count({ where: { programId } }),
    ]);
    return {
      items: rows.map((row) => toLink(row, today)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async linkWorkLocation(
    auth: AuthContext,
    programId: string,
    input: LinkWorkLocationRequest,
    key: string | null = null,
  ): Promise<IdempotentResult<ProgramWorkLocation>> {
    return this.created(
      auth,
      key,
      `POST /organization/programs/${programId}/work-locations`,
      input,
      (b) => programWorkLocationSchema.parse(b),
      async (tx) => {
        const program = await this.lockRow(tx, 'program', programId, () =>
          tx.program.findUniqueOrThrow({ where: { id: programId }, select: { status: true } }),
        );
        const locations = await tx.$queryRaw<{ status: RecordStatus }[]>`
        SELECT status::text AS status FROM work_locations WHERE id = ${input.workLocationId}::uuid FOR SHARE`;
        const location = locations[0];
        if (!location) throw new AccessRefusal('NOT_FOUND', 'No work location with this ID.');
        if (program.status !== 'ACTIVE' || location.status !== 'ACTIVE') {
          throw new AccessRefusal(
            'CONFLICT',
            'Only an active program and an active work location can be linked.',
          );
        }
        // A new link is open-ended, so it overlaps any link of the same pair that has not
        // ended before its start.
        const overlapping = await tx.programWorkLocation.count({
          where: {
            programId,
            workLocationId: input.workLocationId,
            OR: [{ endDate: null }, { endDate: { gte: toDbDate(input.startDate) } }],
          },
        });
        if (overlapping > 0) {
          throw new AccessRefusal(
            'CONFLICT',
            'This program is already linked to this work location for an overlapping period.',
          );
        }
        const row = await tx.programWorkLocation.create({
          data: {
            programId,
            workLocationId: input.workLocationId,
            startDate: toDbDate(input.startDate),
            createdById: auth.user.id,
          },
          include: { workLocation: { select: { id: true, name: true, status: true } } },
        });
        await this.audit.record(
          {
            action: 'organization.program_location.linked',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'program_work_location', id: row.id },
            details: {
              programId,
              workLocationId: input.workLocationId,
              startDate: input.startDate,
            },
          },
          tx,
        );
        return toLink(row, await this.today(tx));
      },
    );
  }

  async endProgramWorkLocation(
    auth: AuthContext,
    linkId: string,
    input: EndProgramWorkLocationRequest,
  ): Promise<ProgramWorkLocation> {
    return this.write(auth, async (tx) => {
      const found = await tx.programWorkLocation.findUnique({
        where: { id: linkId },
        select: { programId: true },
      });
      if (!found)
        throw new AccessRefusal('NOT_FOUND', 'No program work-location link with this ID.');
      // Lock order: program, then the link.
      await tx.$queryRaw`SELECT id FROM programs WHERE id = ${found.programId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM program_work_locations WHERE id = ${linkId}::uuid FOR UPDATE`;
      const link = await tx.programWorkLocation.findUniqueOrThrow({ where: { id: linkId } });
      if (link.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
      if (link.endDate !== null)
        throw new AccessRefusal('CONFLICT', 'This link has already ended.');
      if (input.endDate < fromDbDate(link.startDate)) {
        throw new AccessRefusal('VALIDATION_FAILED', 'The request body is invalid.', undefined, {
          errors: [
            {
              location: 'body',
              path: 'endDate',
              code: 'custom',
              message: 'must not be before the start date',
            },
          ],
        });
      }
      const row = await tx.programWorkLocation.update({
        where: { id: linkId },
        data: {
          endDate: toDbDate(input.endDate),
          endedById: auth.user.id,
          version: { increment: 1 },
        },
        include: { workLocation: { select: { id: true, name: true, status: true } } },
      });
      await this.audit.record(
        {
          action: 'organization.program_location.ended',
          outcome: 'SUCCESS',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'program_work_location', id: linkId },
          reason: input.reason,
          details: {
            programId: row.programId,
            workLocationId: row.workLocationId,
            endDate: input.endDate,
          },
        },
        tx,
      );
      return toLink(row, await this.today(tx));
    });
  }

  // -------------------------------------------------------------------------
  // Shared internals
  // -------------------------------------------------------------------------

  /**
   * A create: `organization.manage` under the shared access lock, made idempotent by the
   * optional `Idempotency-Key` (the stored response is the created reference record, which
   * holds no personal data).
   */
  private created<T>(
    auth: AuthContext,
    key: string | null,
    scope: string,
    body: unknown,
    parseStored: (stored: unknown) => T,
    work: (tx: Tx) => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    return this.write(auth, (tx) =>
      this.idempotency.run(
        tx,
        { actorUserId: auth.user.id, key, scope, body },
        parseStored,
        async () => ({
          status: 201,
          body: await work(tx),
        }),
      ),
    );
  }

  /** `organization.manage`, re-checked in the transaction under the SHARED access lock. */
  private async write<T>(auth: AuthContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.mutations.run(auth, ['organization.manage'], (tx) => work(tx), {
        lock: 'shared',
      });
    } catch (error) {
      // A unique index lost a race with a concurrent identical create or rename.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppException('CONFLICT', {
          detail: 'A record with this name or code already exists.',
        });
      }
      throw error;
    }
  }

  private async today(reader: Tx | PrismaService): Promise<string> {
    return localDate(this.clock.now(), await this.organization.timezone(reader));
  }

  private async lockRow<T>(
    tx: Tx,
    subject: Subject,
    id: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ${TABLE[subject]} WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0)
      throw new AccessRefusal('NOT_FOUND', `No ${LABEL[subject]} with this ID.`);
    return load();
  }

  private assertTransition(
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

  /** Case-insensitive uniqueness of the name/title and the optional code (null = unchanged). */
  private async assertUnique(
    tx: Tx,
    subject: Subject,
    name: string | null,
    code: string | null,
    excludeId?: string,
  ): Promise<void> {
    const nameColumn = subject === 'position' ? Prisma.raw('title') : Prisma.raw('name');
    const exclude = excludeId ? Prisma.sql`AND id <> ${excludeId}::uuid` : Prisma.empty;
    if (name !== null) {
      const clash = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ${TABLE[subject]} WHERE ${nameColumn} = ${name}::citext ${exclude} LIMIT 1`;
      if (clash.length > 0) {
        throw new AccessRefusal(
          'CONFLICT',
          `A ${LABEL[subject]} with this ${subject === 'position' ? 'title' : 'name'} already exists.`,
        );
      }
    }
    if (code !== null && subject !== 'work_location') {
      const clash = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ${TABLE[subject]} WHERE code = ${code}::citext ${exclude} LIMIT 1`;
      if (clash.length > 0) {
        throw new AccessRefusal('CONFLICT', `A ${LABEL[subject]} with this code already exists.`);
      }
    }
  }

  /**
   * One bounded page of ids in a stable order (field, then id), plus a count. Search
   * patterns are escaped so `%`, `_` and backslash match literally.
   */
  private async pageIds(
    subject: Subject,
    query: OrganizationListQuery,
    search: (pattern: string) => Prisma.Sql[],
  ): Promise<{ ids: string[]; total: number }> {
    const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.status) conditions.push(Prisma.sql`t.status = ${query.status}::record_status`);
    if (query.q) {
      const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conditions.push(Prisma.sql`(${Prisma.join(search(pattern), ' OR ')})`);
    }
    const where = Prisma.join(conditions, ' AND ');
    const nameColumn = subject === 'position' ? Prisma.raw('t.title') : Prisma.raw('t.name');
    // Column and direction come from validated enums, never from raw input.
    const column = query.sort === 'createdAt' ? Prisma.raw('t.created_at') : nameColumn;
    const direction = query.order === 'desc' ? Prisma.raw('DESC') : Prisma.raw('ASC');
    const [page, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM ${TABLE[subject]} t WHERE ${where}
        ORDER BY ${column} ${direction}, t.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM ${TABLE[subject]} t WHERE ${where}`,
    ]);
    return { ids: page.map((r) => r.id), total: Number(counted[0]?.total ?? 0n) };
  }

  private async programUsage(
    reader: Tx | PrismaService,
    programId: string,
  ): Promise<ProgramDetail['usage']> {
    const today = await this.today(reader);
    const grants = await reader.$queryRaw<{ total: bigint }[]>`
      SELECT count(*) AS total FROM user_role_grants
      WHERE scope_type = 'PROGRAM' AND scope_id = ${programId}::uuid AND revoked_at IS NULL`;
    return {
      openWorkLocationLinks: await this.openLinkCount(reader, { programId }, today),
      unrevokedProgramGrants: Number(grants[0]?.total ?? 0n),
      currentOrUpcomingAssignments: await this.openAssignmentCount(reader, { programId }, today),
    };
  }

  /**
   * Current or upcoming non-cancelled assignments using a program, position or work location
   * (Batch 2.4). A database trigger refuses the deactivation too; this gives the friendly count.
   */
  private async openAssignmentCount(
    reader: Tx | PrismaService,
    ref: { programId?: string; positionId?: string; workLocationId?: string },
    today: string,
  ): Promise<number> {
    const column = ref.programId
      ? Prisma.sql`program_id = ${ref.programId}::uuid`
      : ref.positionId
        ? Prisma.sql`position_id = ${ref.positionId}::uuid`
        : Prisma.sql`work_location_id = ${ref.workLocationId ?? null}::uuid`;
    const rows = await reader.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM assignments
      WHERE ${column} AND status = 'ACTIVE' AND (end_date IS NULL OR end_date >= ${today}::date)`;
    return Number(rows[0]?.n ?? 0n);
  }

  /** Links that are current or upcoming (no end, or ending today or later). */
  private openLinkCount(
    reader: Tx | PrismaService,
    where: { programId?: string; workLocationId?: string },
    today: string,
  ): Promise<number> {
    return reader.programWorkLocation.count({
      where: { ...where, OR: [{ endDate: null }, { endDate: { gte: toDbDate(today) } }] },
    });
  }

  private record(
    tx: Tx,
    auth: AuthContext,
    subject: Subject,
    verb: 'created' | 'updated',
    id: string,
    details: Record<string, unknown>,
  ): Promise<unknown> {
    return this.audit.record(
      {
        action: `organization.${subject}.${verb}`,
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: subject, id },
        details,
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
// Mapping helpers
// ---------------------------------------------------------------------------

function notFound(subject: Subject): AppException {
  return new AppException('NOT_FOUND', { detail: `No ${LABEL[subject]} with this ID.` });
}

function optionalDate(value: string | null | undefined): Date | null {
  return value ? toDbDate(value) : null;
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

function toProgram(row: ProgramRow): Program {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    description: row.description,
    operationalStartDate: row.operationalStartDate ? fromDbDate(row.operationalStartDate) : null,
    operationalEndDate: row.operationalEndDate ? fromDbDate(row.operationalEndDate) : null,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPosition(row: PositionRow): Position {
  return {
    id: row.id,
    title: row.title,
    code: row.code,
    category: row.category,
    description: row.description,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toWorkLocation(row: WorkLocationRow): WorkLocation {
  return {
    id: row.id,
    name: row.name,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    city: row.city,
    province: row.province,
    postalCode: row.postalCode,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toLink(
  row: {
    id: string;
    programId: string;
    startDate: Date;
    endDate: Date | null;
    version: number;
    createdAt: Date;
    workLocation: { id: string; name: string; status: RecordStatus };
  },
  today: string,
): ProgramWorkLocation {
  const startDate = fromDbDate(row.startDate);
  const endDate = row.endDate ? fromDbDate(row.endDate) : null;
  return {
    id: row.id,
    programId: row.programId,
    workLocation: row.workLocation,
    startDate,
    endDate,
    phase: effectivePhase(startDate, endDate, today),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  };
}
