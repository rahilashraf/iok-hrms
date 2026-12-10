import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import {
  AttendanceCorrectionController,
  AttendanceEventsReadController,
} from './attendance-correction.controller.js';
import { AttendanceCorrectionService } from './attendance-correction.service.js';
import { AttendanceEventsReadService } from './attendance-events-read.service.js';

/** Event correction, void, session replacement and the evidence read (Phase 4, Batch 4.6-min B). */
@Module({
  imports: [AccessModule, IdempotencyModule],
  controllers: [AttendanceCorrectionController, AttendanceEventsReadController],
  providers: [AttendanceCorrectionService, AttendanceEventsReadService],
  exports: [AttendanceCorrectionService],
})
export class AttendanceCorrectionModule {}
