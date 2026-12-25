import { Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import {
  idParamsSchema,
  type MoveFutureDutiesPreview,
  type MoveFutureDutiesPreviewQuery,
  moveFutureDutiesPreviewQuerySchema,
  type MoveFutureDutiesRequest,
  moveFutureDutiesRequestSchema,
  type MoveFutureDutiesResponse,
  type ScheduleImpactPreview,
  type ScheduleImpactQuery,
  scheduleImpactQuerySchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import { PreviewRateLimit } from '../common/security/preview-rate-limit.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { WorkforceImpactService } from './workforce-impact.service.js';

type Id = { id: string };

/**
 * Workforce impact (Phase 3, Batch 3.2; R4.2, S16; API-CONTRACTS §9.1).
 *
 * - `GET /assignments/:id/schedule-impact`: `assignments.manage` covering the assignment gives
 *   the counts; items need schedule access to them; the token needs `schedules.manage` over
 *   every affected duty.
 * - `POST /schedules/assignments/:id/move-future-duties`: `schedules.manage` over both
 *   assignments (the same Person); `Idempotency-Key` and the preview's `previewToken` required.
 * - `GET /schedules/assignments/:id/move-future-duties/preview` (Batch 3.8C, D-2): the same
 *   authorization; non-mutating (the move is computed and rolled back).
 * - P38C-L2: both previews are limited per user and per route ({@link PreviewRateLimit}:
 *   `429 RATE_LIMITED` with `Retry-After`); the move itself is not.
 */
@Controller()
export class ScheduleImpactController {
  constructor(
    private readonly impact: WorkforceImpactService,
    private readonly previewLimit: PreviewRateLimit,
  ) {}

  @Get('assignments/:id/schedule-impact')
  @RequirePermissionsForResource('assignments.manage')
  preview(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(scheduleImpactQuerySchema) q: ScheduleImpactQuery,
  ): Promise<ScheduleImpactPreview> {
    return this.previewLimit.run(auth, 'scheduleImpact', () => this.impact.preview(auth, p.id, q));
  }

  @Get('schedules/assignments/:id/move-future-duties/preview')
  @RequirePermissionsForResource('schedules.manage')
  previewMoveFutureDuties(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(moveFutureDutiesPreviewQuerySchema) q: MoveFutureDutiesPreviewQuery,
  ): Promise<MoveFutureDutiesPreview> {
    return this.previewLimit.run(auth, 'moveFutureDutiesPreview', () =>
      this.impact.previewMoveFutureDuties(auth, p.id, q),
    );
  }

  @Post('schedules/assignments/:id/move-future-duties')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  async moveFutureDuties(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(moveFutureDutiesRequestSchema) body: MoveFutureDutiesRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MoveFutureDutiesResponse> {
    const result = await this.impact.moveFutureDuties(auth, p.id, body, key);
    res.status(result.status);
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }
}
