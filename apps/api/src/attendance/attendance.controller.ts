import { Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import {
  type AttendancePolicy,
  type AttendancePolicyBinding,
  type AttendancePolicyListQuery,
  attendancePolicyListQuerySchema,
  type AttendancePolicyListResponse,
  type AttendancePolicyResolution,
  type AttendancePolicyResolutionQuery,
  attendancePolicyResolutionQuerySchema,
  type CreateAttendancePolicyBindingRequest,
  createAttendancePolicyBindingRequestSchema,
  type CreateAttendancePolicyRequest,
  createAttendancePolicyRequestSchema,
  type CreateAttendancePolicyRevisionRequest,
  createAttendancePolicyRevisionRequestSchema,
  idParamsSchema,
  type ReplaceAttendancePolicyBindingRequest,
  replaceAttendancePolicyBindingRequestSchema,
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
import { AttendancePolicyService } from './attendance-policy.service.js';

type Id = { id: string };

/**
 * Attendance policy foundation (Phase 4, Batch 4.1; API-CONTRACTS §10).
 *
 * - Reads: `attendance.read` or `attendance.policies.manage`, required organization-wide by the
 *   service (the route guard only checks that one is held somewhere).
 * - Writes: `attendance.policies.manage` organization-wide (P4-D2), re-checked in the
 *   transaction. Creating POSTs accept `Idempotency-Key`; the binding replacement uses `version`.
 * - Resolution: `attendance.read` covering the assignment on the date (checked by the service).
 * - Recalculation (`/attendance/recalculations…`) is not implemented in this batch: no route
 *   exists, so it cannot be called.
 */
@Controller('attendance')
export class AttendanceController {
  constructor(private readonly policies: AttendancePolicyService) {}

  @Get('policies')
  @RequireAnyPermission('attendance.read', 'attendance.policies.manage')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendancePolicyListQuerySchema) query: AttendancePolicyListQuery,
  ): Promise<AttendancePolicyListResponse> {
    return this.policies.list(auth, query);
  }

  @Get('policies/:id')
  @RequireAnyPermission('attendance.read', 'attendance.policies.manage')
  get(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<AttendancePolicy> {
    return this.policies.get(auth, p.id);
  }

  @Post('policies')
  @RequirePermissions('attendance.policies.manage')
  async create(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createAttendancePolicyRequestSchema) body: CreateAttendancePolicyRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendancePolicy> {
    return respond(res, await this.policies.create(auth, body, key));
  }

  @Post('policies/:id/revisions')
  @RequirePermissions('attendance.policies.manage')
  async createRevision(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createAttendancePolicyRevisionRequestSchema)
    body: CreateAttendancePolicyRevisionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendancePolicy> {
    return respond(res, await this.policies.createRevision(auth, p.id, body, key));
  }

  @Post('policy-bindings')
  @RequirePermissions('attendance.policies.manage')
  async createBinding(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createAttendancePolicyBindingRequestSchema)
    body: CreateAttendancePolicyBindingRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendancePolicyBinding> {
    return respond(res, await this.policies.createBinding(auth, body, key));
  }

  @Patch('policy-bindings/:id')
  @HttpCode(200)
  @RequirePermissions('attendance.policies.manage')
  replaceBinding(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(replaceAttendancePolicyBindingRequestSchema)
    body: ReplaceAttendancePolicyBindingRequest,
  ): Promise<AttendancePolicyBinding> {
    return this.policies.replaceBinding(auth, p.id, body);
  }

  @Get('policy-resolution')
  @RequirePermissionsForResource('attendance.read')
  resolve(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendancePolicyResolutionQuerySchema) query: AttendancePolicyResolutionQuery,
  ): Promise<AttendancePolicyResolution> {
    return this.policies.resolveForCaller(auth, query);
  }
}

function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
