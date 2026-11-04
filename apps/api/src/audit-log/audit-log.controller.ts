import { Controller, Get } from '@nestjs/common';
import {
  type AuditEventListQuery,
  auditEventListQuerySchema,
  type AuditEventListResponse,
} from '@iok/contracts';
import { RequirePermissions } from '../access/access-decorators.js';
import { ValidatedQuery } from '../common/validation/zod-validation.pipe.js';
import { AuditLogService } from './audit-log.service.js';

/**
 * Read-only audit-log viewer API. `audit.read` organisation-wide (decision Q3: its own
 * permission, held by the built-in Owner role and not by Admins). GET only: there is no
 * route that changes, deletes or bulk-exports audit events.
 */
@Controller('audit')
export class AuditLogController {
  constructor(private readonly auditLog: AuditLogService) {}

  @Get('events')
  @RequirePermissions('audit.read')
  events(
    @ValidatedQuery(auditEventListQuerySchema) query: AuditEventListQuery,
  ): Promise<AuditEventListResponse> {
    return this.auditLog.list(query);
  }
}
