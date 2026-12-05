import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import {
  AttendanceDayController,
  MyAttendanceDayController,
} from './attendance-read.controller.js';
import { AttendanceReadService } from './attendance-read.service.js';

/** Batch 4.5B-2: attendance day detail and self-service reads (read-only). */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [AttendanceDayController, MyAttendanceDayController],
  providers: [AttendanceReadService],
})
export class AttendanceReadModule {}
