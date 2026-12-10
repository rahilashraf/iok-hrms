import { Controller, Get, Header, Post, Res } from '@nestjs/common';
import {
  type AttendanceEventChangeResponse,
  type AttendanceEventCorrectRequest,
  attendanceEventCorrectRequestSchema,
  type AttendanceEventList,
  type AttendanceEventsQuery,
  attendanceEventsQuerySchema,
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
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { AttendanceCorrectionService } from './attendance-correction.service.js';
import { AttendanceEventsReadService } from './attendance-events-read.service.js';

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

/**
 * Batch 4.6-min B (D-4, A18): `GET /attendance/people/:id/events?from&to`, raw evidence with its
 * chains for at most 31 days. `attendance.read` declared for a resource; the service requires
 * ORGANIZATION scope or coverage of every assignment on every returned date.
 */
@Controller('attendance/people')
export class AttendanceEventsReadController {
  constructor(private readonly events: AttendanceEventsReadService) {}

  @Get(':id/events')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(attendanceEventsQuerySchema) q: AttendanceEventsQuery,
  ): Promise<AttendanceEventList> {
    return this.events.list(auth, p.id, q);
  }
}
