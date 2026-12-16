import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AttendanceCorrectionModule } from '../attendance-correction/attendance-correction.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import {
  AllocationDecisionsController,
  AttendanceApprovalsController,
  AttendanceExceptionsController,
  CorrectionRequestsController,
  MyCorrectionRequestsController,
} from './attendance-review.controller.js';
import { AllocationDecisionsService } from './allocation-decisions.service.js';
import { AttendanceApprovalsService } from './attendance-approvals.service.js';
import { AttendanceExceptionsService } from './attendance-exceptions.service.js';
import { CorrectionAcceptanceService } from './correction-acceptance.service.js';
import { CorrectionRequestsService } from './correction-requests.service.js';

/**
 * Batch 4.6-min A: attendance exception review and employee correction requests (OPEN-DECISIONS
 * §0o), accepting requests (Batch 4.6-min B, which reuses the event-correction service) and
 * attendance-day approvals (Batch 4.6B PR-1) and allocation decisions (Phase 4.6C PR-1).
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule, AttendanceCorrectionModule],
  controllers: [
    AllocationDecisionsController,
    AttendanceApprovalsController,
    AttendanceExceptionsController,
    CorrectionRequestsController,
    MyCorrectionRequestsController,
  ],
  providers: [
    AllocationDecisionsService,
    AttendanceApprovalsService,
    AttendanceExceptionsService,
    CorrectionRequestsService,
    CorrectionAcceptanceService,
  ],
})
export class AttendanceReviewModule {}
