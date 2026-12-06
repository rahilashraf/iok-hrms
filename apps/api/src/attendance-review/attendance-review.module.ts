import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import {
  AttendanceExceptionsController,
  CorrectionRequestsController,
  MyCorrectionRequestsController,
} from './attendance-review.controller.js';
import { AttendanceExceptionsService } from './attendance-exceptions.service.js';
import { CorrectionRequestsService } from './correction-requests.service.js';

/**
 * Batch 4.6-min A: attendance exception review and employee correction requests (OPEN-DECISIONS
 * §0o). Event correction and void, and accepting requests, are Batch 4.6-min B; approvals and
 * recalculation are 4.6B.
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [
    AttendanceExceptionsController,
    CorrectionRequestsController,
    MyCorrectionRequestsController,
  ],
  providers: [AttendanceExceptionsService, CorrectionRequestsService],
})
export class AttendanceReviewModule {}
