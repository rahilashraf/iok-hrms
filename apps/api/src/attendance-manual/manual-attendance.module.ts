import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { ManualAttendanceController } from './manual-attendance.controller.js';
import { ManualAttendanceService } from './manual-attendance.service.js';

/** Administrative manual attendance entry (Phase 4, Batch 4.3B). Corrections and voids: 4.6. */
@Module({
  imports: [AccessModule, IdempotencyModule],
  controllers: [ManualAttendanceController],
  providers: [ManualAttendanceService],
})
export class ManualAttendanceModule {}
