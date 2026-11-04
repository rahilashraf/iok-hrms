import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { OrganizationController } from './organization.controller.js';
import { OrganizationService } from './organization.service.js';
import { StructureController } from './structure.controller.js';
import { StructureService } from './structure.service.js';

/** Organization and program structure (Phase 2, Batch 2.1). */
@Module({
  imports: [AccessModule, IdempotencyModule],
  controllers: [OrganizationController, StructureController],
  providers: [OrganizationService, StructureService],
  exports: [OrganizationService],
})
export class OrganizationModule {}
