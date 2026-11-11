import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  type ActivateEligibilityRequest,
  activateEligibilityRequestSchema,
  type ClassificationReport,
  type ClassifyRequirementRequest,
  classifyRequirementRequestSchema,
  type EligibilityRequirement,
  idParamsSchema,
  type SchedulingEligibility,
} from '@iok/contracts';
import { RequireAnyPermission, RequirePermissions } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedBody, ValidatedParams } from '../common/validation/zod-validation.pipe.js';
import { EligibilityEnforcementService } from './eligibility-enforcement.service.js';

/**
 * Batch 3.4A: eligibility classification and enforcement activation (refinement R11;
 * API-CONTRACTS §10.1; Decisions S34, S43). Authority beyond the route permission (downgrades
 * from BLOCKING; activation) is checked in the service.
 */
@Controller('organization')
export class EligibilityEnforcementController {
  constructor(private readonly service: EligibilityEnforcementService) {}

  @Get('eligibility-requirements/classification-report')
  @RequirePermissions('organization.read')
  report(@CurrentAuth() auth: AuthContext): Promise<ClassificationReport> {
    return this.service.report(auth);
  }

  @Post('eligibility-requirements/:id/classify')
  @HttpCode(200)
  @RequirePermissions('organization.manage')
  classify(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: { id: string },
    @ValidatedBody(classifyRequirementRequestSchema) body: ClassifyRequirementRequest,
  ): Promise<EligibilityRequirement> {
    return this.service.classify(auth, p.id, body);
  }

  @Get('scheduling-eligibility')
  @RequireAnyPermission('organization.read', 'schedules.read')
  state(@CurrentAuth() auth: AuthContext): Promise<SchedulingEligibility> {
    return this.service.state(auth);
  }

  @Post('scheduling-eligibility/activate')
  @HttpCode(200)
  @RequirePermissions('organization.manage_safeguarding')
  activate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(activateEligibilityRequestSchema) body: ActivateEligibilityRequest,
  ): Promise<SchedulingEligibility> {
    return this.service.activate(auth, body);
  }
}
