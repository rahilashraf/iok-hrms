import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { SchedulesController } from './schedules.controller.js';
import { SchedulingService } from './scheduling.service.js';

/** Scheduling: core templates and duties (Phase 3, Batch 3.1A). */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [SchedulesController],
  providers: [SchedulingService],
})
export class SchedulingModule {}
