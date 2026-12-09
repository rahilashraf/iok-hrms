import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { AttendanceCorrectionController } from './attendance-correction.controller.js';
import { AttendanceCorrectionService } from './attendance-correction.service.js';

/** Event correction, void and session replacement (Phase 4, Batch 4.6-min B). */
@Module({
  imports: [AccessModule, IdempotencyModule],
  controllers: [AttendanceCorrectionController],
  providers: [AttendanceCorrectionService],
  exports: [AttendanceCorrectionService],
})
export class AttendanceCorrectionModule {}
