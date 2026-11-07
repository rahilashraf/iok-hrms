import { Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import {
  type ArchiveRecordRequest,
  archiveRecordRequestSchema,
  type CreateQualificationRequest,
  createQualificationRequestSchema,
  type EligibilityResponse,
  idParamsSchema,
  type PersonQualification,
  type QualificationListQuery,
  qualificationListQuerySchema,
  type QualificationListResponse,
  type QualificationVerification,
  type UpdateQualificationRequest,
  updateQualificationRequestSchema,
  type VerifyQualificationRequest,
  verifyQualificationRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { QualificationsService } from './qualifications.service.js';

type Id = { id: string };

/** Qualifications and derived eligibility (Phase 2, Batch 2.10; API-CONTRACTS §8). */
@Controller()
export class QualificationsController {
  constructor(private readonly qualifications: QualificationsService) {}

  @Get('people/:id/qualifications')
  @RequirePermissionsForResource('documents.read')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(qualificationListQuerySchema) q: QualificationListQuery,
  ): Promise<QualificationListResponse> {
    return this.qualifications.list(auth, p.id, q);
  }

  @Post('people/:id/qualifications')
  @RequirePermissionsForResource('documents.manage')
  async create(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createQualificationRequestSchema) body: CreateQualificationRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PersonQualification> {
    const result = await this.qualifications.create(auth, p.id, body, key);
    res.status(result.status);
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Patch('qualifications/:id')
  @RequirePermissionsForResource('documents.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateQualificationRequestSchema) body: UpdateQualificationRequest,
  ): Promise<PersonQualification> {
    return this.qualifications.update(auth, p.id, body);
  }

  @Post('qualifications/:id/archive')
  @HttpCode(200)
  @RequirePermissionsForResource('documents.manage')
  archive(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(archiveRecordRequestSchema) body: ArchiveRecordRequest,
  ): Promise<PersonQualification> {
    return this.qualifications.archive(auth, p.id, body);
  }

  @Post('qualifications/:id/verifications')
  @RequirePermissionsForResource('documents.verify')
  verify(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(verifyQualificationRequestSchema) body: VerifyQualificationRequest,
  ): Promise<QualificationVerification> {
    return this.qualifications.verify(auth, p.id, body);
  }

  @Get('people/:id/eligibility')
  @RequirePermissionsForResource('documents.read')
  eligibility(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<EligibilityResponse> {
    return this.qualifications.eligibility(auth, p.id);
  }
}
