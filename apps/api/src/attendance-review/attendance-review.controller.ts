import { Controller, Get, Header, HttpCode, Post, Res } from '@nestjs/common';
import {
  type AttendanceAllocationDecisionHistory,
  type AttendanceAllocationDecisionHistoryQuery,
  attendanceAllocationDecisionHistoryQuerySchema,
  type AttendanceAllocationDecisionRequest,
  attendanceAllocationDecisionRequestSchema,
  type AttendanceAllocationDecisionResult,
  type AttendanceApproval,
  type AttendanceApprovalList,
  type AttendanceApprovalListQuery,
  attendanceApprovalListQuerySchema,
  type AttendanceApprovalReject,
  attendanceApprovalRejectSchema,
  type AttendanceApprovalReopen,
  attendanceApprovalReopenSchema,
  type AttendanceApprovalRequest,
  attendanceApprovalRequestSchema,
  type AttendanceApprovalResult,
  type AttendanceCorrectionAccept,
  type AttendanceCorrectionAcceptResponse,
  attendanceCorrectionAcceptSchema,
  type AttendanceCorrectionCreate,
  attendanceCorrectionCreateSchema,
  type AttendanceCorrectionList,
  type AttendanceCorrectionListQuery,
  attendanceCorrectionListQuerySchema,
  type AttendanceCorrectionReject,
  attendanceCorrectionRejectSchema,
  type AttendanceCorrectionRequest,
  type AttendanceCorrectionVersion,
  attendanceCorrectionVersionSchema,
  type AttendanceExceptionBulkDismiss,
  attendanceExceptionBulkDismissSchema,
  type AttendanceExceptionBulkResult,
  type AttendanceExceptionItem,
  type AttendanceExceptionList,
  type AttendanceExceptionListQuery,
  attendanceExceptionListQuerySchema,
  type AttendanceExceptionReopen,
  attendanceExceptionReopenSchema,
  type AttendanceExceptionResolve,
  attendanceExceptionResolveSchema,
  idParamsSchema,
  type MyAttendanceCorrectionList,
  type MyAttendanceCorrectionListQuery,
  myAttendanceCorrectionListQuerySchema,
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
import { AllocationDecisionsService } from './allocation-decisions.service.js';
import { AttendanceApprovalsService } from './attendance-approvals.service.js';
import { AttendanceExceptionsService } from './attendance-exceptions.service.js';
import { CorrectionAcceptanceService } from './correction-acceptance.service.js';
import { CorrectionRequestsService } from './correction-requests.service.js';

type Id = { id: string };

/**
 * Batch 4.6-min A: attendance exception review (API-CONTRACTS §7; OPEN-DECISIONS §0o). The guard
 * only checks that the permission is held at some scope; the service decides per exception
 * (D1–D3). Reopen needs ORGANIZATION `attendance.reopen` (P4-D18), checked by the service.
 */
@Controller('attendance/exceptions')
export class AttendanceExceptionsController {
  constructor(private readonly exceptions: AttendanceExceptionsService) {}

  @Get()
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceExceptionListQuerySchema) q: AttendanceExceptionListQuery,
  ): Promise<AttendanceExceptionList> {
    return this.exceptions.list(auth, q);
  }

  // Declared before `:id` so the literal path is never read as an id.
  @Post('bulk-dismiss')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage')
  @Header('Cache-Control', 'no-store')
  bulkDismiss(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(attendanceExceptionBulkDismissSchema) body: AttendanceExceptionBulkDismiss,
  ): Promise<AttendanceExceptionBulkResult> {
    return this.exceptions.bulkDismiss(auth, body);
  }

  @Get(':id')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  detail(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<AttendanceExceptionItem> {
    return this.exceptions.detail(auth, p.id);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage')
  @Header('Cache-Control', 'no-store')
  resolve(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceExceptionResolveSchema) body: AttendanceExceptionResolve,
  ): Promise<AttendanceExceptionItem> {
    return this.exceptions.resolve(auth, p.id, body);
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.reopen')
  @Header('Cache-Control', 'no-store')
  reopen(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceExceptionReopenSchema) body: AttendanceExceptionReopen,
  ): Promise<AttendanceExceptionItem> {
    return this.exceptions.reopen(auth, p.id, body);
  }
}

/**
 * Batch 4.6-min A: correction requests for reviewers (API-CONTRACTS §8). `attendance.manage`
 * covering every assignment of the Person on the request's date, or ORGANIZATION (D1); never
 * the requester. Accept (Batch 4.6-min B) appends the decider's correction or missing punch.
 */
@Controller('attendance/correction-requests')
export class CorrectionRequestsController {
  constructor(
    private readonly requests: CorrectionRequestsService,
    private readonly acceptance: CorrectionAcceptanceService,
  ) {}

  @Get()
  @RequirePermissionsForResource('attendance.manage')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceCorrectionListQuerySchema) q: AttendanceCorrectionListQuery,
  ): Promise<AttendanceCorrectionList> {
    return this.requests.list(auth, q);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage')
  @Header('Cache-Control', 'no-store')
  reject(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceCorrectionRejectSchema) body: AttendanceCorrectionReject,
  ): Promise<AttendanceCorrectionRequest> {
    return this.requests.reject(auth, p.id, body);
  }

  /** Batch 4.6-min B (BATCH-4.6MIN-B-DESIGN §3.6, §14.3): `Idempotency-Key` as every accept. */
  @Post(':id/accept')
  @RequirePermissionsForResource('attendance.manage')
  async accept(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceCorrectionAcceptSchema) body: AttendanceCorrectionAccept,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceCorrectionAcceptResponse> {
    const result = await this.acceptance.accept(auth, p.id, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }
}

/** Batch 4.6-min A: the caller's own correction requests (SELF `attendance.read`, P4-D19). */
@Controller('me/attendance/correction-requests')
export class MyCorrectionRequestsController {
  constructor(private readonly requests: CorrectionRequestsService) {}

  /** Phase 4.8 A1 (G3): the caller's own requests, read only, newest first. */
  @Get()
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  listMine(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(myAttendanceCorrectionListQuerySchema) q: MyAttendanceCorrectionListQuery,
  ): Promise<MyAttendanceCorrectionList> {
    return this.requests.listMine(auth, q);
  }

  @Post()
  @RequirePermissionsForResource('attendance.read')
  async create(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(attendanceCorrectionCreateSchema) body: AttendanceCorrectionCreate,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceCorrectionRequest> {
    const result = await this.requests.create(auth, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  withdraw(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceCorrectionVersionSchema) body: AttendanceCorrectionVersion,
  ): Promise<AttendanceCorrectionRequest> {
    return this.requests.withdraw(auth, p.id, body);
  }
}

/**
 * Batch 4.6B PR-1: attendance-day approvals (API-CONTRACTS §9). The guard only checks that the
 * permission is held at some scope; the service decides per assignment-day (coverage on the date,
 * age protection, self and separation rules). Approve and reject require `Idempotency-Key`.
 */
@Controller('attendance/approvals')
export class AttendanceApprovalsController {
  constructor(private readonly approvals: AttendanceApprovalsService) {}

  @Get()
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceApprovalListQuerySchema) q: AttendanceApprovalListQuery,
  ): Promise<AttendanceApprovalList> {
    return this.approvals.list(auth, q);
  }

  @Post()
  @RequirePermissionsForResource('attendance.approve')
  async approve(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(attendanceApprovalRequestSchema) body: AttendanceApprovalRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceApprovalResult> {
    const result = await this.approvals.approve(auth, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Post('reject')
  @RequirePermissionsForResource('attendance.approve')
  async reject(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(attendanceApprovalRejectSchema) body: AttendanceApprovalReject,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceApprovalResult> {
    const result = await this.approvals.reject(auth, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.reopen')
  @Header('Cache-Control', 'no-store')
  reopen(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(attendanceApprovalReopenSchema) body: AttendanceApprovalReopen,
  ): Promise<AttendanceApproval> {
    return this.approvals.reopen(auth, p.id, body);
  }
}

/**
 * Phase 4.6C PR-1: allocation decisions (API-CONTRACTS §5b; OPEN-DECISIONS §0ac). The guard only
 * checks that the permission is held at some scope; the service requires ORGANIZATION.
 */
@Controller('attendance')
export class AllocationDecisionsController {
  constructor(private readonly decisions: AllocationDecisionsService) {}

  @Post('allocation-decisions')
  @RequirePermissionsForResource('attendance.manage')
  async record(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(attendanceAllocationDecisionRequestSchema)
    body: AttendanceAllocationDecisionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AttendanceAllocationDecisionResult> {
    const result = await this.decisions.record(auth, body, key);
    res.status(result.status);
    res.setHeader('Cache-Control', 'no-store');
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Get('people/:id/allocation-decisions')
  @RequirePermissionsForResource('attendance.read')
  @Header('Cache-Control', 'no-store')
  history(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(attendanceAllocationDecisionHistoryQuerySchema)
    q: AttendanceAllocationDecisionHistoryQuery,
  ): Promise<AttendanceAllocationDecisionHistory> {
    return this.decisions.history(auth, p.id, q);
  }
}
