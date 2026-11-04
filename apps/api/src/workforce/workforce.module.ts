import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { PeopleController } from './people.controller.js';
import { PeopleService } from './people.service.js';
import { WorkController } from './work.controller.js';
import { WorkService } from './work.service.js';

/** Workforce: people (Phase 2, Batch 2.3), engagements and assignments (Batch 2.4). */
@Module({
  imports: [AccessModule, IdempotencyModule, OrganizationModule],
  controllers: [PeopleController, WorkController],
  providers: [PeopleService, WorkService],
})
export class WorkforceModule {}
