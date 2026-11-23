import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AttendanceJobsController } from './attendance-jobs.controller.js';
import { AttendanceJobsService } from './attendance-jobs.service.js';

/**
 * Attendance background jobs (Phase 4, Batch 4.3B; P4-D22 option a): missing clock-out
 * detection, the physical recompute consumer and short-lived-data cleanup, run by the one
 * leading API instance; plus the aggregate job-status read.
 */
@Module({
  imports: [AccessModule],
  controllers: [AttendanceJobsController],
  providers: [AttendanceJobsService],
  exports: [AttendanceJobsService],
})
export class AttendanceJobsModule {}
