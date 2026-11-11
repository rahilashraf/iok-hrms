import { Controller, Get, Headers, HttpCode, Patch, Post, Res } from '@nestjs/common';
import {
  type Assignment,
  type AssignmentEndResponse,
  type AssignmentListQuery,
  assignmentListQuerySchema,
  type AssignmentListResponse,
  type CancelWorkRecordRequest,
  cancelWorkRecordRequestSchema,
  type CreateAssignmentRequest,
  createAssignmentRequestSchema,
  type CreateEngagementRequest,
  createEngagementRequestSchema,
  type EndRecordRequest,
  endRecordRequestSchema,
  type Engagement,
  type EngagementEndResponse,
  type EngagementListQuery,
  engagementListQuerySchema,
  type EngagementListResponse,
  idParamsSchema,
  type UpdateAssignmentRequest,
  updateAssignmentRequestSchema,
  type UpdateEngagementRequest,
  updateEngagementRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissions, RequirePermissionsForResource } from '../access/access-decorators.js';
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
import { WorkService } from './work.service.js';

type Id = { id: string };

/**
 * Engagements and assignments (Phase 2, Batch 2.4; API-CONTRACTS.md §5).
 *
 * - Reads declare `workforce.read` for a resource; coverage (organization-wide in this batch)
 *   and age protection are decided in SQL, and hidden Persons' records are `404`.
 * - Engagement changes need organization-wide `workforce.manage` (P32).
 * - Assignment changes need `assignments.manage` at an evaluable scope (Batch 2.8: the
 *   organization or a PROGRAM); the service requires coverage of each program involved (both
 *   for a transfer), organization scope to reinstate an ended assignment, and the Person and
 *   assignment visible to the caller (`workforce.read`).
 *
 * The caller's own assignments are `GET /me/assignments` (Batch 2.5, `SelfController`).
 */
@Controller()
export class WorkController {
  constructor(private readonly work: WorkService) {}

  @Get('people/:id/engagements')
  @RequirePermissionsForResource('workforce.read')
  listEngagements(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(engagementListQuerySchema) q: EngagementListQuery,
  ): Promise<EngagementListResponse> {
    return this.work.listEngagements(auth, p.id, q);
  }

  @Post('people/:id/engagements')
  @RequirePermissions('workforce.manage')
  async createEngagement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createEngagementRequestSchema) body: CreateEngagementRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Engagement> {
    return respond(res, await this.work.createEngagement(auth, p.id, body, key));
  }

  @Get('engagements/:id')
  @RequirePermissionsForResource('workforce.read')
  engagement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<Engagement> {
    return this.work.getEngagement(auth, p.id);
  }

  @Patch('engagements/:id')
  @RequirePermissions('workforce.manage')
  updateEngagement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateEngagementRequestSchema) body: UpdateEngagementRequest,
  ): Promise<Engagement> {
    return this.work.updateEngagement(auth, p.id, body);
  }

  @Post('engagements/:id/end')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  async endEngagement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endRecordRequestSchema) body: EndRecordRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EngagementEndResponse> {
    return respond(res, await this.work.endEngagement(auth, p.id, body, key));
  }

  @Post('engagements/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  async cancelEngagement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelWorkRecordRequestSchema) body: CancelWorkRecordRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Engagement> {
    return respond(res, await this.work.cancelEngagement(auth, p.id, body, key));
  }

  @Get('assignments')
  @RequirePermissionsForResource('workforce.read')
  listAssignments(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(assignmentListQuerySchema) q: AssignmentListQuery,
  ): Promise<AssignmentListResponse> {
    return this.work.listAssignments(auth, q);
  }

  @Post('engagements/:id/assignments')
  @RequirePermissionsForResource('assignments.manage')
  async createAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createAssignmentRequestSchema) body: CreateAssignmentRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Assignment> {
    return respond(res, await this.work.createAssignment(auth, p.id, body, key));
  }

  @Get('assignments/:id')
  @RequirePermissionsForResource('workforce.read')
  assignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<Assignment> {
    return this.work.getAssignment(auth, p.id);
  }

  @Patch('assignments/:id')
  @RequirePermissionsForResource('assignments.manage')
  async updateAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateAssignmentRequestSchema) body: UpdateAssignmentRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Assignment> {
    return respond(res, await this.work.updateAssignment(auth, p.id, body, key));
  }

  @Post('assignments/:id/end')
  @HttpCode(200)
  @RequirePermissionsForResource('assignments.manage')
  async endAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endRecordRequestSchema) body: EndRecordRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AssignmentEndResponse> {
    return respond(res, await this.work.endAssignment(auth, p.id, body, key));
  }

  @Post('assignments/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('assignments.manage')
  async cancelAssignment(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelWorkRecordRequestSchema) body: CancelWorkRecordRequest,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Assignment> {
    return respond(res, await this.work.cancelAssignment(auth, p.id, body, key));
  }
}

/** Send an idempotent create's status (the original one on replay) and mark replays. */
function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
