import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AttendanceCorrectionModule } from '../attendance-correction/attendance-correction.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import {
  AttendanceApprovalsController,
  AttendanceExceptionsController,
  CorrectionRequestsController,
  MyCorrectionRequestsController,
} from './attendance-review.controller.js';
import { AttendanceApprovalsService } from './attendance-approvals.service.js';
import { AttendanceExceptionsService } from './attendance-exceptions.service.js';
import { CorrectionAcceptanceService } from './correction-acceptance.service.js';
import { CorrectionRequestsService } from './correction-requests.service.js';

/**
 * Batch 4.6-min A: attendance exception review and employee correction requests (OPEN-DECISIONS
 * §0o), accepting requests (Batch 4.6-min B, which reuses the event-correction service) and
 * attendance-day approvals (Batch 4.6B PR-1). Recalculation is 4.6B PR-2.
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule, AttendanceCorrectionModule],
  controllers: [
    AttendanceApprovalsController,
    AttendanceExceptionsController,
    CorrectionRequestsController,
    MyCorrectionRequestsController,
  ],
  providers: [
    AttendanceApprovalsService,
    AttendanceExceptionsService,
    CorrectionRequestsService,
    CorrectionAcceptanceService,
  ],
})
export class AttendanceReviewModule {}
