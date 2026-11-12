import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { SchedulesController } from './schedules.controller.js';
import { EligibilityEnforcementController } from './eligibility-enforcement.controller.js';
import { EligibilityEnforcementService } from './eligibility-enforcement.service.js';
import { OverlapService } from './overlap.service.js';
import { PublicationService } from './publication.service.js';
import { SchedulingService } from './scheduling.service.js';
import { TimetableService } from './timetable.service.js';
import { ScheduleImpactController } from './schedule-impact.controller.js';
import { WorkforceImpactService } from './workforce-impact.service.js';

/** Scheduling: core templates and duties (Batch 3.1A); Salah responsibility slots (3.1B);
 * publication and workforce impact (3.2). */
@Module({
  imports: [AccessModule, AuthModule, IdempotencyModule],
  controllers: [SchedulesController, ScheduleImpactController, EligibilityEnforcementController],
  providers: [
    SchedulingService,
    TimetableService,
    PublicationService,
    WorkforceImpactService,
    OverlapService,
    EligibilityEnforcementService,
  ],
  exports: [SchedulingService, PublicationService, WorkforceImpactService],
})
export class SchedulingModule {}
