import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AttendanceCorrectionModule } from '../attendance-correction/attendance-correction.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import {
  AttendanceExceptionsController,
  CorrectionRequestsController,
  MyCorrectionRequestsController,
} from './attendance-review.controller.js';
import { AttendanceExceptionsService } from './attendance-exceptions.service.js';
import { CorrectionAcceptanceService } from './correction-acceptance.service.js';
import { CorrectionRequestsService } from './correction-requests.service.js';

/**
 * Batch 4.6-min A: attendance exception review and employee correction requests (OPEN-DECISIONS
 * §0o), and accepting requests (Batch 4.6-min B, which reuses the event-correction service);
 * approvals and recalculation are 4.6B.
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule, AttendanceCorrectionModule],
  controllers: [
    AttendanceExceptionsController,
    CorrectionRequestsController,
    MyCorrectionRequestsController,
  ],
  providers: [AttendanceExceptionsService, CorrectionRequestsService, CorrectionAcceptanceService],
})
export class AttendanceReviewModule {}
