import { Controller, Get, Patch, Put } from '@nestjs/common';
import {
  idParamsSchema,
  type LegalEmployer,
  type LegalEmployerListResponse,
  type LegalIdentityChangeRequest,
  legalIdentityChangeRequestSchema,
  type Organization,
  type OrganizationReferenceQuery,
  organizationReferenceQuerySchema,
  type OrganizationReferenceResponse,
  type UpdateLegalEmployerRequest,
  updateLegalEmployerRequestSchema,
  type UpdateOrganizationRequest,
  updateOrganizationRequestSchema,
} from '@iok/contracts';
import { RequireAnyPermission, RequirePermissions } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { OrganizationService } from './organization.service.js';

/**
 * The organization, its legal employer and reference lists (Phase 2, Batch 2.1).
 *
 * - `organization.read` / `organization.manage` (OWNER, ADMIN): view and ordinary changes.
 * - `organization.manage_identity` (non-delegable: OWNER only): the protected legal names.
 * - No route creates, deletes or deactivates the organization or a legal employer, or
 *   changes the time zone: those are migration-only (decision P36, ARCHITECTURE §2.5).
 */
@Controller('organization')
export class OrganizationController {
  constructor(private readonly organization: OrganizationService) {}

  @Get()
  @RequirePermissions('organization.read')
  get(): Promise<Organization> {
    return this.organization.get();
  }

  @Patch()
  @RequirePermissions('organization.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(updateOrganizationRequestSchema) body: UpdateOrganizationRequest,
  ): Promise<Organization> {
    return this.organization.update(auth, body);
  }

  @Put('identity')
  @RequirePermissions('organization.manage_identity')
  changeLegalName(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(legalIdentityChangeRequestSchema) body: LegalIdentityChangeRequest,
  ): Promise<Organization> {
    return this.organization.changeOrganizationLegalName(auth, body);
  }

  @Get('legal-employers')
  @RequirePermissions('organization.read')
  listEmployers(): Promise<LegalEmployerListResponse> {
    return this.organization.listEmployers();
  }

  @Patch('legal-employers/:id')
  @RequirePermissions('organization.manage')
  updateEmployer(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(updateLegalEmployerRequestSchema) body: UpdateLegalEmployerRequest,
  ): Promise<LegalEmployer> {
    return this.organization.updateEmployer(auth, params.id, body);
  }

  @Put('legal-employers/:id/identity')
  @RequirePermissions('organization.manage_identity')
  changeEmployerLegalName(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(legalIdentityChangeRequestSchema) body: LegalIdentityChangeRequest,
  ): Promise<LegalEmployer> {
    return this.organization.changeEmployerLegalName(auth, params.id, body);
  }

  /**
   * Minimal lists for form pickers. The approved contract opens it to any of
   * `organization.read`, `workforce.read`, `assignments.manage` and `documents.manage`; each
   * is added here only in the batch that activates it (a reserved permission must never
   * open a route), so Batch 2.1 lists `organization.read` alone.
   */
  @Get('reference')
  @RequireAnyPermission('organization.read')
  reference(
    @ValidatedQuery(organizationReferenceQuerySchema) query: OrganizationReferenceQuery,
  ): Promise<OrganizationReferenceResponse> {
    return this.organization.reference(query);
  }
}
