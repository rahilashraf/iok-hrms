import { Controller, Post, Res } from '@nestjs/common';
import {
  type ManualAttendanceEventRequest,
  type ManualAttendanceEventResponse,
  manualAttendanceEventRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import { ValidatedBody } from '../common/validation/zod-validation.pipe.js';
import { ManualAttendanceService } from './manual-attendance.service.js';

/**
 * `POST /attendance/events` (Batch 4.3B; API-CONTRACTS §4): one MANUAL attendance event,
 * session-authenticated with CSRF, `attendance.manage` (sensitive: the existing MFA rule),
 * `Idempotency-Key` (user scope). Never a signed kiosk action.
 */
@Controller('attendance')
export class ManualAttendanceController {
  constructor(private readonly manual: ManualAttendanceService) {}

  @Post('events')
  @RequirePermissionsForResource('attendance.manage')
  async record(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(manualAttendanceEventRequestSchema) body: ManualAttendanceEventRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ManualAttendanceEventResponse> {
    const result = await this.manual.record(auth, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }
}
