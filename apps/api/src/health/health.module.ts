import { Module } from '@nestjs/common';
import { DatabaseProbe, PrismaDatabaseProbe } from './database-probe.js';
import { HealthController } from './health.controller.js';
import { HealthService } from './health.service.js';

@Module({
  controllers: [HealthController],
  providers: [HealthService, { provide: DatabaseProbe, useClass: PrismaDatabaseProbe }],
})
export class HealthModule {}
