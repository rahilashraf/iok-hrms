import { Module } from '@nestjs/common';
import { KioskModule } from '../kiosk/kiosk.module.js';
import { KioskCaptureController } from './attendance-capture.controller.js';
import { AttendanceCaptureService } from './attendance-capture.service.js';

/**
 * Attendance capture core (Phase 4, Batch 4.3A): signed kiosk actions, raw evidence, timed
 * sessions and breaks, capture-time exceptions and durable recompute requests. Manual entry, the
 * detection job and the recompute consumer are Batch 4.3B; allocations are Batch 4.5.
 */
@Module({
  imports: [KioskModule],
  controllers: [KioskCaptureController],
  providers: [AttendanceCaptureService],
})
export class AttendanceCaptureModule {}
