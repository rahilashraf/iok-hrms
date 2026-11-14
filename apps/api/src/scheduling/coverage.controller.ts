import { Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import {
  type CancelCoverageAssignmentRequest,
  cancelCoverageAssignmentRequestSchema,
  type CoverageAssignment,
  type CoverageBoardQuery,
  coverageBoardQuerySchema,
  type CoverageBoardResponse,
  type CoverageCandidatesQuery,
  coverageCandidatesQuerySchema,
  type CoverageCandidatesResponse,
  type CoverageRequirement,
  type CreateCoverageAssignmentRequest,
  createCoverageAssignmentRequestSchema,
  type CreateCoverageRequirementRequest,
  createCoverageRequirementRequestSchema,
  idParamsSchema,
  type ReleaseCoverageAssignmentRequest,
  releaseCoverageAssignmentRequestSchema,
  type ReleaseCoverageRequirementRequest,
  releaseCoverageRequirementRequestSchema,
  type StageCoverageAssignmentRequest,
  stageCoverageAssignmentRequestSchema,
  type WithdrawCoverageRequirementRequest,
  withdrawCoverageRequirementRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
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
import { CoverageService } from './coverage.service.js';

type Id = { id: string };

/**
 * Supply coverage (Phase 3, Batch 3.4B; API-CONTRACTS §4 and §10.2 as reconciled in
 * docs/phase-3/BATCH-3.4B-NOTES.md §2; Q2, Q4).
 *
 * Reads declare `schedules.read`, writes `schedules.manage`, for a resource; the service decides
 * reach in SQL (hidden = `404`) and re-checks working access to the duty and the substitute's
 * assignment inside the transaction. Nothing here publishes.
 */
@Controller('schedules')
export class CoverageController {
  constructor(private readonly coverage: CoverageService) {}

  @Get('coverage')
  @RequirePermissionsForResource('schedules.read')
  board(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(coverageBoardQuerySchema) q: CoverageBoardQuery,
  ): Promise<CoverageBoardResponse> {
    return this.coverage.board(auth, q);
  }

  @Post('occurrences/:id/coverage-requirements')
  @RequirePermissionsForResource('schedules.manage')
  async createRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createCoverageRequirementRequestSchema) body: CreateCoverageRequirementRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CoverageRequirement> {
    return respond(res, await this.coverage.createRequirement(auth, p.id, body, key));
  }

  @Post('coverage-requirements/:id/release')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  releaseRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(releaseCoverageRequirementRequestSchema) body: ReleaseCoverageRequirementRequest,
  ): Promise<CoverageRequirement> {
    return this.coverage.releaseRequirement(auth, p.id, body);
  }

  @Post('coverage-requirements/:id/withdraw')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  withdrawRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(withdrawCoverageRequirementRequestSchema)
    body: WithdrawCoverageRequirementRequest,
  ): Promise<CoverageRequirement> {
    return this.coverage.withdrawRequirement(auth, p.id, body, 'withdraw');
  }

  /** P34B-2: the §4 route, an alias of `withdraw` (R12 reserves CANCELLED for duty cancellation). */
  @Post('coverage-requirements/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  cancelRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(withdrawCoverageRequirementRequestSchema)
    body: WithdrawCoverageRequirementRequest,
  ): Promise<CoverageRequirement> {
    return this.coverage.withdrawRequirement(auth, p.id, body, 'cancel');
  }

  @Get('coverage-requirements/:id/candidates')
  @RequirePermissionsForResource('schedules.manage')
  candidates(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(coverageCandidatesQuerySchema) q: CoverageCandidatesQuery,
  ): Promise<CoverageCandidatesResponse> {
    return this.coverage.candidates(auth, p.id, q);
  }

  @Post('coverage-requirements/:id/assignments')
  @RequirePermissionsForResource('schedules.manage')
  async createCoverage(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createCoverageAssignmentRequestSchema) body: CreateCoverageAssignmentRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CoverageAssignment> {
    return respond(res, await this.coverage.createCoverage(auth, p.id, body, key));
  }

  @Post('coverage-assignments/:id/stage')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  stage(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(stageCoverageAssignmentRequestSchema) body: StageCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    return this.coverage.stage(auth, p.id, body);
  }

  @Post('coverage-assignments/:id/release')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  releaseCoverage(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(releaseCoverageAssignmentRequestSchema) body: ReleaseCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    return this.coverage.releaseCoverage(auth, p.id, body);
  }

  @Post('coverage-assignments/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  cancelCoverage(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelCoverageAssignmentRequestSchema) body: CancelCoverageAssignmentRequest,
  ): Promise<CoverageAssignment> {
    return this.coverage.cancelCoverage(auth, p.id, body);
  }
}

function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
