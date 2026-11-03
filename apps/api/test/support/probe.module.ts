import { Controller, ForbiddenException, Get, HttpCode, Module, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../../src/audit/audit.service.js';
import { Public } from '../../src/auth/auth-context.js';
import { AppException } from '../../src/common/errors/app-exception.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../../src/common/validation/zod-validation.pipe.js';

/**
 * Test-only routes that exercise the global infrastructure through the real application.
 * Mounted only via `createApp(config, { extraModules: [ProbeModule] })` in integration tests.
 */
export const probeCalls = { items: 0 };

const itemParams = z.object({ id: z.uuid() }).strict();
const itemQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    mode: z.enum(['draft', 'final']).optional(),
  })
  .strict();
const itemBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.email(),
    password: z.string().min(12),
    tags: z.array(z.string().min(1)).max(3).optional(),
  })
  .strict();

// Public: these probes exercise infrastructure, not authentication.
@Public()
@Controller('__probe')
export class ProbeController {
  constructor(private readonly audit: AuditService) {}

  @Post('items/:id')
  @HttpCode(201)
  createItem(
    @ValidatedParams(itemParams) params: z.infer<typeof itemParams>,
    @ValidatedQuery(itemQuery) query: z.infer<typeof itemQuery>,
    @ValidatedBody(itemBody) body: z.infer<typeof itemBody>,
  ) {
    probeCalls.items += 1;
    return { id: params.id, limit: query.limit ?? null, name: body.name };
  }

  @Get('unexpected')
  unexpected(): never {
    throw new Error(
      'connect failed for postgresql://iok:SuperSecretDbPw@db.internal:5432/iok_hrms (token=abc123)',
    );
  }

  @Get('app-error')
  appError(): never {
    throw new AppException('CONFLICT', { detail: 'The record was changed by someone else.' });
  }

  @Get('framework-error')
  frameworkError(): never {
    throw new ForbiddenException('internal policy name: payroll.override.secret-rule');
  }

  @Post('audit')
  @HttpCode(201)
  async recordAudit() {
    const event = await this.audit.record({
      action: 'probe.audit.recorded',
      actor: { type: 'SYSTEM', label: 'integration-probe' },
      subject: { type: 'probe', id: 'p-1' },
      details: { field: 'name', password: 'should-never-be-stored' },
    });
    return { id: event.id };
  }
}

@Module({ controllers: [ProbeController] })
export class ProbeModule {}
