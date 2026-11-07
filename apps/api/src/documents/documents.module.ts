import { type DynamicModule, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdempotencyModule } from '../common/idempotency/idempotency.module.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { WorkforceModule } from '../workforce/workforce.module.js';
import { DocumentConfigController } from './document-config.controller.js';
import { DocumentConfigService } from './document-config.service.js';
import { DocumentReconciliationService } from './document-reconciliation.service.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { QualificationsController } from './qualifications.controller.js';
import { QualificationsService } from './qualifications.service.js';
import type { DocumentStore } from './storage/document-store.js';
import { NoDocumentScanner } from './storage/scanner.js';
import { createDocumentStore, DOCUMENT_SCANNER, DOCUMENT_STORE } from './storage/store-factory.js';
import { UploadGate } from './upload.js';

export interface DocumentsModuleOptions {
  /** Test harness only: a store instance to use instead of the configured one. */
  readonly store?: DocumentStore | null;
}

/**
 * Documents, qualifications and eligibility (Phase 2, Batch 2.10). The document store comes
 * from configuration (`DOCUMENT_STORAGE`); tests may inject one (memory or a mocked Drive).
 */
@Module({})
export class DocumentsModule {
  static forRoot(options: DocumentsModuleOptions = {}): DynamicModule {
    return {
      module: DocumentsModule,
      imports: [AccessModule, IdempotencyModule, OrganizationModule, WorkforceModule],
      controllers: [DocumentConfigController, DocumentsController, QualificationsController],
      providers: [
        DocumentConfigService,
        DocumentsService,
        QualificationsService,
        DocumentReconciliationService,
        UploadGate,
        {
          provide: DOCUMENT_STORE,
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) =>
            options.store !== undefined ? options.store : createDocumentStore(config),
        },
        { provide: DOCUMENT_SCANNER, useValue: new NoDocumentScanner() },
      ],
      exports: [DOCUMENT_STORE, DocumentReconciliationService],
    };
  }
}
