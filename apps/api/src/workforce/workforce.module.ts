import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { PeopleController } from './people.controller.js';
import { PeopleService } from './people.service.js';

/** Workforce: people (Phase 2, Batch 2.3). Engagements and assignments arrive in Batch 2.4. */
@Module({
  imports: [AccessModule, IdempotencyModule, OrganizationModule],
  controllers: [PeopleController],
  providers: [PeopleService],
})
export class WorkforceModule {}
