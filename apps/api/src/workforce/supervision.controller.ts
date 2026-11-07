import { Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import {
  type CancelRecordRequest,
  cancelRecordRequestSchema,
  type CreateAssignmentSupervisionRequest,
  createAssignmentSupervisionRequestSchema,
  type CreatePersonSupervisionRequest,
  createPersonSupervisionRequestSchema,
  type CreateProgramOversightRequest,
  createProgramOversightRequestSchema,
  type EndRelationshipRequest,
  endRelationshipRequestSchema,
  idParamsSchema,
  type PersonSupervisionResponse,
  type ProgramOversight,
  type ProgramOversightListResponse,
  type SupervisionCreateResponse,
  type SupervisionListQuery,
  supervisionListQuerySchema,
  type SupervisionListResponse,
  type SupervisionRelationship,
} from '@iok/contracts';
import type { Response } from 'express';
import {
  RequireAnyPermission,
  RequirePermissions,
  RequirePermissionsForResource,
} from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import type { IdempotentResult } from '../common/idempotency/idempotency.service.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { SupervisionService } from './supervision.service.js';

type Id = { id: string };

/**
 * Supervision and program oversight (Phase 2, Batch 2.7; API-CONTRACTS.md §6).
 *
 * - Reads declare `workforce.read` for a resource (organization-wide in this batch; the
 *   service decides visibility and age protection in SQL). The oversight list also accepts
 *   `organization.read` (either permission, organization-wide).
 * - Assignment supervision changes need `assignments.manage` covering the assignment's
 *   program (organization or PROGRAM scope, Batch 2.8; resource guard here, checked in the
 *   service). Person-level supervision and oversight need it organization-wide.
 * - **None of these routes creates, changes or implies a role grant.**
 */
@Controller()
export class SupervisionController {
  constructor(private readonly supervision: SupervisionService) {}

  @Get('assignments/:id/supervision')
  @RequirePermissionsForResource('workforce.read')
  listForAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(supervisionListQuerySchema) q: SupervisionListQuery,
  ): Promise<SupervisionListResponse> {
    return this.supervision.listForAssignment(auth, p.id, q);
  }

  @Post('assignments/:id/supervision')
  @RequirePermissionsForResource('assignments.manage')
  async createForAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createAssignmentSupervisionRequestSchema)
    body: CreateAssignmentSupervisionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupervisionCreateResponse> {
    return respond(res, await this.supervision.createForAssignment(auth, p.id, body, key));
  }

  @Get('people/:id/supervision')
  @RequirePermissionsForResource('workforce.read')
  forPerson(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(supervisionListQuerySchema) q: SupervisionListQuery,
  ): Promise<PersonSupervisionResponse> {
    return this.supervision.forPerson(auth, p.id, q);
  }

  @Post('people/:id/supervision')
  @RequirePermissions('assignments.manage')
  async createForPerson(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createPersonSupervisionRequestSchema) body: CreatePersonSupervisionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupervisionCreateResponse> {
    return respond(res, await this.supervision.createForPerson(auth, p.id, body, key));
  }

  @Post('supervision/:id/end')
  @HttpCode(200)
  @RequirePermissionsForResource('assignments.manage')
  end(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endRelationshipRequestSchema) body: EndRelationshipRequest,
  ): Promise<SupervisionRelationship> {
    return this.supervision.end(auth, p.id, body);
  }

  @Post('supervision/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('assignments.manage')
  cancel(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelRecordRequestSchema) body: CancelRecordRequest,
  ): Promise<SupervisionRelationship> {
    return this.supervision.cancel(auth, p.id, body);
  }

  @Get('organization/programs/:id/oversight')
  @RequireAnyPermission('organization.read', 'workforce.read')
  listOversight(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(supervisionListQuerySchema) q: SupervisionListQuery,
  ): Promise<ProgramOversightListResponse> {
    return this.supervision.listOversight(auth, p.id, q);
  }

  @Post('organization/programs/:id/oversight')
  @RequirePermissions('assignments.manage')
  async createOversight(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createProgramOversightRequestSchema) body: CreateProgramOversightRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProgramOversight> {
    return respond(res, await this.supervision.createOversight(auth, p.id, body, key));
  }

  @Post('oversight/:id/end')
  @HttpCode(200)
  @RequirePermissions('assignments.manage')
  endOversight(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endRelationshipRequestSchema) body: EndRelationshipRequest,
  ): Promise<ProgramOversight> {
    return this.supervision.endOversight(auth, p.id, body);
  }

  @Post('oversight/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('assignments.manage')
  cancelOversight(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelRecordRequestSchema) body: CancelRecordRequest,
  ): Promise<ProgramOversight> {
    return this.supervision.cancelOversight(auth, p.id, body);
  }
}

/** Send an idempotent create's status (the original one on replay) and mark replays. */
function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
