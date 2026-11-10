import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { SchedulesController } from './schedules.controller.js';
import { SchedulingService } from './scheduling.service.js';
import { TimetableService } from './timetable.service.js';

/** Scheduling: core templates and duties (Batch 3.1A); Salah responsibility slots (3.1B). */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [SchedulesController],
  providers: [SchedulingService, TimetableService],
})
export class SchedulingModule {}
