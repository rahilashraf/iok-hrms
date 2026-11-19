import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { AttendanceController } from './attendance.controller.js';
import { AttendancePolicyService } from './attendance-policy.service.js';

/**
 * Attendance (Phase 4). Batch 4.1: the policy foundation only (policies, revisions, bindings,
 * resolution). No kiosk, PIN, capture, session, presence, allocation, exception, correction or
 * approval route exists in this batch.
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [AttendanceController],
  providers: [AttendancePolicyService],
  exports: [AttendancePolicyService],
})
export class AttendanceModule {}
