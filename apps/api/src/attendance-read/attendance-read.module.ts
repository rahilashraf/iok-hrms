import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AttendancePeriodService } from './attendance-period.service.js';
import {
  AttendanceDayController,
  AttendanceListsController,
  MyAttendanceDayController,
} from './attendance-read.controller.js';
import { AttendanceReadService } from './attendance-read.service.js';

/** Batch 4.5B-2 and Phase 4.8 A1: attendance day, timesheet and list reads (read-only). */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [AttendanceDayController, MyAttendanceDayController, AttendanceListsController],
  providers: [AttendanceReadService, AttendancePeriodService],
})
export class AttendanceReadModule {}
