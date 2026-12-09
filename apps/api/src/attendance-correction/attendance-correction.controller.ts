import { Controller, Post, Res } from '@nestjs/common';
import {
  type AttendanceEventChangeResponse,
  type AttendanceEventCorrectRequest,
  attendanceEventCorrectRequestSchema,
  type AttendanceEventVoidRequest,
  attendanceEventVoidRequestSchema,
  idParamsSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import { ValidatedBody, ValidatedParams } from '../common/validation/zod-validation.pipe.js';
import { AttendanceCorrectionService } from './attendance-correction.service.js';

type Id = { id: string };

/**
 * Batch 4.6-min B: `POST /attendance/events/:id/correct` and `…/void` (API-CONTRACTS §5 as
 * amended by BATCH-4.6MIN-B-DESIGN §12.2 A1/A5): session-authenticated with CSRF,
 * `attendance.manage` (sensitive: the existing MFA rule), `Idempotency-Key` (user scope). The
 * service decides coverage per affected date.
 */
@Controller('attendance/events')
export class AttendanceCorrectionController {
  constructor(private readonly corrections: AttendanceCorrectionService) {}

  @Post(':id/correct')
  @RequirePermissionsForResource('attendance.manage')
  async correct(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceEventCorrectRequestSchema) body: AttendanceEventCorrectRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceEventChangeResponse> {
    const result = await this.corrections.correct(auth, p.id, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Post(':id/void')
  @RequirePermissionsForResource('attendance.manage')
  async void(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceEventVoidRequestSchema) body: AttendanceEventVoidRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceEventChangeResponse> {
    const result = await this.corrections.void(auth, p.id, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }
}
