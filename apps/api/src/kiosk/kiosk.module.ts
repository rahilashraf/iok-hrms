import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { AttendanceIdentitiesService } from './attendance-identities.service.js';
import { KioskDeviceAuth } from './kiosk-device-auth.js';
import { KioskDeviceFlowService } from './kiosk-device-flow.service.js';
import { KioskDevicesService } from './kiosk-devices.service.js';
import { KioskIdentifyService } from './kiosk-identify.service.js';
import {
  KioskAdminController,
  KioskDeviceController,
  MyAttendancePinController,
} from './kiosk.controllers.js';

/**
 * Registered kiosks and PIN authentication (Phase 4, Batch 4.2). No attendance capture: the
 * interaction-token validation and consumption primitives are exported for Batches 4.3 and 4.4.
 */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [KioskAdminController, MyAttendancePinController, KioskDeviceController],
  providers: [
    KioskDeviceAuth,
    KioskDeviceFlowService,
    KioskDevicesService,
    KioskIdentifyService,
    AttendanceIdentitiesService,
  ],
  exports: [KioskDeviceAuth, KioskIdentifyService],
})
export class KioskModule {}
