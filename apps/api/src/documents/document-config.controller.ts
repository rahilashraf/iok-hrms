import { Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import {
  type ConfigListQuery,
  configListQuerySchema,
  type CreateDocumentCategoryRequest,
  createDocumentCategoryRequestSchema,
  type CreateEligibilityRequirementRequest,
  createEligibilityRequirementRequestSchema,
  type CreateQualificationTypeRequest,
  createQualificationTypeRequestSchema,
  type DocumentCategory,
  type DocumentCategoryListResponse,
  type DocumentOptionsResponse,
  type EligibilityRequirement,
  type EligibilityRequirementListQuery,
  eligibilityRequirementListQuerySchema,
  type EligibilityRequirementListResponse,
  type EndEligibilityRequirementRequest,
  endEligibilityRequirementRequestSchema,
  idParamsSchema,
  type QualificationType,
  type QualificationTypeListResponse,
  type RecordLifecycleRequest,
  recordLifecycleRequestSchema,
  type UpdateDocumentCategoryRequest,
  updateDocumentCategoryRequestSchema,
  type UpdateQualificationTypeRequest,
  updateQualificationTypeRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequireAnyPermission, RequirePermissions } from '../access/access-decorators.js';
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
import { DocumentConfigService } from './document-config.service.js';

type Id = { id: string };

/**
 * Document and qualification configuration (Phase 2, Batch 2.10; API-CONTRACTS §8): read with
 * organization-wide `organization.read`, changed with organization-wide `organization.manage`.
 * Available whether or not document storage is configured (no document bytes involved).
 */
@Controller('organization')
export class DocumentConfigController {
  constructor(private readonly config: DocumentConfigService) {}

  /**
   * Picker options (Batch 2.11): active category and qualification type names for upload and
   * qualification forms. Program-scoped document managers hold `documents.manage` but not
   * `organization.read`, so they need this to use those forms at all.
   */
  @Get('document-options')
  @RequireAnyPermission('organization.read', 'documents.manage')
  options(@CurrentAuth() auth: AuthContext): Promise<DocumentOptionsResponse> {
    return this.config.options(auth);
  }

  // Document categories -------------------------------------------------------

  @Get('document-categories')
  @RequirePermissions('organization.read')
  listCategories(
    @ValidatedQuery(configListQuerySchema) q: ConfigListQuery,
  ): Promise<DocumentCategoryListResponse> {
    return this.config.listCategories(q);
  }

  @Post('document-categories')
  @RequirePermissions('organization.manage')
  async createCategory(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createDocumentCategoryRequestSchema) body: CreateDocumentCategoryRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentCategory> {
    return respond(res, await this.config.createCategory(auth, body, key));
  }

  @Get('document-categories/:id')
  @RequirePermissions('organization.read')
  category(@ValidatedParams(idParamsSchema) p: Id): Promise<DocumentCategory> {
    return this.config.category(p.id);
  }

  @Patch('document-categories/:id')
  @RequirePermissions('organization.manage')
  updateCategory(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateDocumentCategoryRequestSchema) body: UpdateDocumentCategoryRequest,
  ): Promise<DocumentCategory> {
    return this.config.updateCategory(auth, p.id, body);
  }

  @Post('document-categories/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  deactivateCategory(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<DocumentCategory> {
    return this.config.setCategoryStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post('document-categories/:id/reactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  reactivateCategory(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<DocumentCategory> {
    return this.config.setCategoryStatus(auth, p.id, 'ACTIVE', body);
  }

  // Qualification types -------------------------------------------------------

  @Get('qualification-types')
  @RequirePermissions('organization.read')
  listTypes(
    @ValidatedQuery(configListQuerySchema) q: ConfigListQuery,
  ): Promise<QualificationTypeListResponse> {
    return this.config.listTypes(q);
  }

  @Post('qualification-types')
  @RequirePermissions('organization.manage')
  async createType(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createQualificationTypeRequestSchema) body: CreateQualificationTypeRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<QualificationType> {
    return respond(res, await this.config.createType(auth, body, key));
  }

  @Get('qualification-types/:id')
  @RequirePermissions('organization.read')
  type(@ValidatedParams(idParamsSchema) p: Id): Promise<QualificationType> {
    return this.config.type(p.id);
  }

  @Patch('qualification-types/:id')
  @RequirePermissions('organization.manage')
  updateType(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateQualificationTypeRequestSchema) body: UpdateQualificationTypeRequest,
  ): Promise<QualificationType> {
    return this.config.updateType(auth, p.id, body);
  }

  @Post('qualification-types/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  deactivateType(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<QualificationType> {
    return this.config.setTypeStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post('qualification-types/:id/reactivate')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  reactivateType(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(recordLifecycleRequestSchema) body: RecordLifecycleRequest,
  ): Promise<QualificationType> {
    return this.config.setTypeStatus(auth, p.id, 'ACTIVE', body);
  }

  // Eligibility requirements --------------------------------------------------

  @Get('eligibility-requirements')
  @RequirePermissions('organization.read')
  listRequirements(
    @ValidatedQuery(eligibilityRequirementListQuerySchema) q: EligibilityRequirementListQuery,
  ): Promise<EligibilityRequirementListResponse> {
    return this.config.listRequirements(q);
  }

  @Post('eligibility-requirements')
  @RequirePermissions('organization.manage')
  async createRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createEligibilityRequirementRequestSchema)
    body: CreateEligibilityRequirementRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EligibilityRequirement> {
    return respond(res, await this.config.createRequirement(auth, body, key));
  }

  @Get('eligibility-requirements/:id')
  @RequirePermissions('organization.read')
  requirement(@ValidatedParams(idParamsSchema) p: Id): Promise<EligibilityRequirement> {
    return this.config.requirement(p.id);
  }

  @Post('eligibility-requirements/:id/end')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  endRequirement(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endEligibilityRequirementRequestSchema) body: EndEligibilityRequirementRequest,
  ): Promise<EligibilityRequirement> {
    return this.config.endRequirement(auth, p.id, body);
  }
}

function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
