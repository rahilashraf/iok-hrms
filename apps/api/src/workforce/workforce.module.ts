import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { SchedulingModule } from '../scheduling/scheduling.module.js';
import { AccountLinkController, SelfController } from './account-link.controller.js';
import { AccountLinkService } from './account-link.service.js';
import { PeopleController } from './people.controller.js';
import { PeopleService } from './people.service.js';
import { WorkController } from './work.controller.js';
import { SelfService } from './self.service.js';
import { SupervisionController } from './supervision.controller.js';
import { SupervisionService } from './supervision.service.js';
import { WorkService } from './work.service.js';

/**
 * Workforce: people (Phase 2, Batch 2.3), engagements and assignments (Batch 2.4), account
 * linking and own-record reads (Batch 2.5), supervision and program oversight (Batch 2.7).
 */
@Module({
  imports: [
    AccessModule,
    AuthModule,
    IdempotencyModule,
    IdentityModule,
    OrganizationModule,
    SchedulingModule,
  ],
  controllers: [
    PeopleController,
    WorkController,
    AccountLinkController,
    SelfController,
    SupervisionController,
  ],
  providers: [PeopleService, WorkService, AccountLinkService, SelfService, SupervisionService],
  exports: [PeopleService],
})
export class WorkforceModule {}
