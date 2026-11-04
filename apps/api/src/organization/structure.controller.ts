import { Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  type CreatePositionRequest,
  createPositionRequestSchema,
  type CreateProgramRequest,
  createProgramRequestSchema,
  type CreateWorkLocationRequest,
  createWorkLocationRequestSchema,
  type EndProgramWorkLocationRequest,
  endProgramWorkLocationRequestSchema,
  idParamsSchema,
  linkIdParamsSchema,
  type LinkWorkLocationRequest,
  linkWorkLocationRequestSchema,
  type OrganizationListQuery,
  organizationListQuerySchema,
  type Position,
  type PositionListResponse,
  type Program,
  type ProgramDetail,
  type ProgramListResponse,
  type ProgramWorkLocation,
  type ProgramWorkLocationListQuery,
  programWorkLocationListQuerySchema,
  type ProgramWorkLocationListResponse,
  type RecordLifecycleRequest,
  recordLifecycleRequestSchema,
  type UpdatePositionRequest,
  updatePositionRequestSchema,
  type UpdateProgramRequest,
  updateProgramRequestSchema,
  type UpdateWorkLocationRequest,
  updateWorkLocationRequestSchema,
  type WorkLocation,
  type WorkLocationDetail,
  type WorkLocationListResponse,
} from '@iok/contracts';
import { RequirePermissions } from '../access/access-decorators.js';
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
import { StructureService } from './structure.service.js';

type Id = { id: string };

/**
 * Programs, positions, work locations and program–work-location links (Phase 2, Batch 2.1).
 * Reads need `organization.read`, changes `organization.manage` (both organization-wide).
 * Records are deactivated, reactivated or ended, never deleted.
 */
@Controller('organization')
export class StructureController {
  constructor(private readonly structure: StructureService) {}

  // Programs --------------------------------------------------------------

  @Get('programs')
  @RequirePermissions('organization.read')
  listPrograms(
    @ValidatedQuery(organizationListQuerySchema) q: OrganizationListQuery,
  ): Promise<ProgramListResponse> {
    return this.structure.listPrograms(q);
  }

  @Post('programs')
  @RequirePermissions('organization.manage')
  async createProgram(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createProgramRequestSchema) body: CreateProgramRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Program> {
    return respond(res, await this.structure.createProgram(auth, body, key));
  }

  @Get('programs/:id')
  @RequirePermissions('organization.read')
  program(@ValidatedParams(idParamsSchema) p: Id): Promise<ProgramDetail> {
    return this.structure.programDetail(p.id);
  }

  @Patch('programs/:id')
  @RequirePermissions('organization.manage')
  updateProgram(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateProgramRequestSchema) body: UpdateProgramRequest,
  ): Promise<Program> {
    return this.structure.updateProgram(auth, p.id, body);
  }

  @Post('programs/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  deactivateProgram(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<Program> {
    return this.structure.setProgramStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post('programs/:id/reactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  reactivateProgram(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<Program> {
    return this.structure.setProgramStatus(auth, p.id, 'ACTIVE', body);
  }

  @Get('programs/:id/work-locations')
  @RequirePermissions('organization.read')
  programWorkLocations(
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(programWorkLocationListQuerySchema) q: ProgramWorkLocationListQuery,
  ): Promise<ProgramWorkLocationListResponse> {
    return this.structure.listProgramWorkLocations(p.id, q);
  }

  @Post('programs/:id/work-locations')
  @RequirePermissions('organization.manage')
  async linkWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(linkWorkLocationRequestSchema) body: LinkWorkLocationRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProgramWorkLocation> {
    return respond(res, await this.structure.linkWorkLocation(auth, p.id, body, key));
  }

  @Post('program-work-locations/:linkId/end')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  endProgramWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(linkIdParamsSchema) p: { linkId: string },
    @ValidatedBody(endProgramWorkLocationRequestSchema) body: EndProgramWorkLocationRequest,
  ): Promise<ProgramWorkLocation> {
    return this.structure.endProgramWorkLocation(auth, p.linkId, body);
  }

  // Positions -------------------------------------------------------------

  @Get('positions')
  @RequirePermissions('organization.read')
  listPositions(
    @ValidatedQuery(organizationListQuerySchema) q: OrganizationListQuery,
  ): Promise<PositionListResponse> {
    return this.structure.listPositions(q);
  }

  @Post('positions')
  @RequirePermissions('organization.manage')
  async createPosition(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createPositionRequestSchema) body: CreatePositionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Position> {
    return respond(res, await this.structure.createPosition(auth, body, key));
  }

  @Get('positions/:id')
  @RequirePermissions('organization.read')
  position(@ValidatedParams(idParamsSchema) p: Id): Promise<Position> {
    return this.structure.positionDetail(p.id);
  }

  @Patch('positions/:id')
  @RequirePermissions('organization.manage')
  updatePosition(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updatePositionRequestSchema) body: UpdatePositionRequest,
  ): Promise<Position> {
    return this.structure.updatePosition(auth, p.id, body);
  }

  @Post('positions/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  deactivatePosition(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<Position> {
    return this.structure.setPositionStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post('positions/:id/reactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  reactivatePosition(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<Position> {
    return this.structure.setPositionStatus(auth, p.id, 'ACTIVE', body);
  }

  // Work locations --------------------------------------------------------

  @Get('work-locations')
  @RequirePermissions('organization.read')
  listWorkLocations(
    @ValidatedQuery(organizationListQuerySchema) q: OrganizationListQuery,
  ): Promise<WorkLocationListResponse> {
    return this.structure.listWorkLocations(q);
  }

  @Post('work-locations')
  @RequirePermissions('organization.manage')
  async createWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createWorkLocationRequestSchema) body: CreateWorkLocationRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WorkLocation> {
    return respond(res, await this.structure.createWorkLocation(auth, body, key));
  }

  @Get('work-locations/:id')
  @RequirePermissions('organization.read')
  workLocation(@ValidatedParams(idParamsSchema) p: Id): Promise<WorkLocationDetail> {
    return this.structure.workLocationDetail(p.id);
  }

  @Patch('work-locations/:id')
  @RequirePermissions('organization.manage')
  updateWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateWorkLocationRequestSchema) body: UpdateWorkLocationRequest,
  ): Promise<WorkLocation> {
    return this.structure.updateWorkLocation(auth, p.id, body);
  }

  @Post('work-locations/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  deactivateWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<WorkLocation> {
    return this.structure.setWorkLocationStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post('work-locations/:id/reactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  reactivateWorkLocation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<WorkLocation> {
    return this.structure.setWorkLocationStatus(auth, p.id, 'ACTIVE', body);
  }
}

/** Send an idempotent create's status (the original one on replay) and mark replays. */
function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
