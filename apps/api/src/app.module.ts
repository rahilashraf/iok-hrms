import { type DynamicModule, Module, type Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuditLogModule } from './audit-log/audit-log.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { Clock } from './common/clock.js';
import { PreviewRateLimit } from './common/security/preview-rate-limit.js';
import { ProblemDetailsFilter } from './common/errors/problem-details.filter.js';
import { APP_LOGGER, type AppLogger } from './common/logging/logger.js';
import type { AppConfig } from './config/app-config.js';
import { ConfigModule } from './config/config.module.js';
import { HealthModule } from './health/health.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import type { DocumentStore } from './documents/storage/document-store.js';
import { IdentityModule } from './identity/identity.module.js';
import { OrganizationModule } from './organization/organization.module.js';
import { UsersModule } from './users/users.module.js';
import { WorkforceModule } from './workforce/workforce.module.js';
import { SchedulingModule } from './scheduling/scheduling.module.js';
import { AttendanceModule } from './attendance/attendance.module.js';
import { AttendanceReadModule } from './attendance-read/attendance-read.module.js';
import { AttendanceReviewModule } from './attendance-review/attendance-review.module.js';
import { KioskModule } from './kiosk/kiosk.module.js';
import { AttendanceCaptureModule } from './attendance-capture/attendance-capture.module.js';
import { AttendanceJobsModule } from './attendance-jobs/attendance-jobs.module.js';
import { AttendanceCorrectionModule } from './attendance-correction/attendance-correction.module.js';
import { ManualAttendanceModule } from './attendance-manual/manual-attendance.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

export interface AppModuleOptions {
  readonly logger: AppLogger;
  readonly clock: Clock;
  /** Test harness only: extra modules (e.g. probe controllers) mounted into the app. */
  readonly extraModules?: readonly Type[];
  /** Test harness only: the document store to use instead of the configured one. */
  readonly documentStore?: DocumentStore | null;
}

/** Process-wide infrastructure providers (logger, clock, preview limit) available to every module. */
@Module({})
class InfrastructureModule {
  static forRoot(options: AppModuleOptions): DynamicModule {
    return {
      module: InfrastructureModule,
      global: true,
      providers: [
        { provide: APP_LOGGER, useValue: options.logger },
        { provide: Clock, useValue: options.clock },
        PreviewRateLimit,
      ],
      exports: [APP_LOGGER, Clock, PreviewRateLimit],
    };
  }
}

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, options: AppModuleOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        InfrastructureModule.forRoot(options),
        PrismaModule,
        AuditModule,
        AuditLogModule,
        AuthModule,
        IdentityModule,
        UsersModule,
        OrganizationModule,
        WorkforceModule,
        SchedulingModule,
        AttendanceModule,
        AttendanceReadModule,
        AttendanceReviewModule,
        KioskModule,
        AttendanceCaptureModule,
        AttendanceJobsModule,
        ManualAttendanceModule,
        AttendanceCorrectionModule,
        NotificationsModule,
        DocumentsModule.forRoot(
          options.documentStore !== undefined ? { store: options.documentStore } : {},
        ),
        HealthModule,
        ...(options.extraModules ?? []),
      ],
      providers: [{ provide: APP_FILTER, useClass: ProblemDetailsFilter }],
    };
  }
}
