import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  type ActivationCompletedResponse,
  type ActivationPreviewResponse,
  type CompleteActivationRequest,
  completeActivationRequestSchema,
  type CompletePasswordResetRequest,
  completePasswordResetRequestSchema,
  type CreateInvitationRequest,
  createInvitationRequestSchema,
  idParamsSchema,
  type InvitationIssuedResponse,
  type InvitationListQuery,
  invitationListQuerySchema,
  type InvitationListResponse,
  type InvitationSummary,
  type IssuePasswordResetRequest,
  issuePasswordResetRequestSchema,
  type PasswordResetCompletedResponse,
  type PasswordResetIssuedResponse,
  type PasswordResetPreviewResponse,
  type ReissueInvitationRequest,
  reissueInvitationRequestSchema,
  type RevokeInvitationRequest,
  revokeInvitationRequestSchema,
  type TokenRequest,
  tokenRequestSchema,
} from '@iok/contracts';
import { RequirePermissions } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth, Public } from '../auth/auth-context.js';
import { getRequestContext } from '../common/context/request-context.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { InvitationService } from './invitation.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { TokenEndpointRateLimit } from './token-rate-limit.js';

/**
 * Invitations and administrator-initiated password resets (permissioned), plus the public
 * one-time-link endpoints. Public endpoints take the token in a JSON body (never the URL),
 * answer every unusable token identically, are rate limited per IP, and never create a
 * session: the user signs in normally afterwards.
 */
@Controller()
export class IdentityController {
  constructor(
    private readonly invitations: InvitationService,
    private readonly resets: PasswordResetService,
    private readonly rateLimit: TokenEndpointRateLimit,
  ) {}

  // ---- Invitations (users.manage; issuing also needs roles.assign) ----------------------

  @Get('invitations')
  @RequirePermissions('users.manage')
  async listInvitations(
    @ValidatedQuery(invitationListQuerySchema) query: InvitationListQuery,
  ): Promise<InvitationListResponse> {
    return { invitations: await this.invitations.list(query.status) };
  }

  @Post('invitations')
  @HttpCode(201)
  @RequirePermissions('users.manage', 'roles.assign')
  createInvitation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createInvitationRequestSchema) body: CreateInvitationRequest,
  ): Promise<InvitationIssuedResponse> {
    return this.invitations.create(auth, body);
  }

  @Post('invitations/:id/reissue')
  @HttpCode(201)
  @RequirePermissions('users.manage', 'roles.assign')
  reissueInvitation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(reissueInvitationRequestSchema) body: ReissueInvitationRequest,
  ): Promise<InvitationIssuedResponse> {
    return this.invitations.reissue(auth, params.id, body);
  }

  @Post('invitations/:id/revoke')
  @HttpCode(200)
  @RequirePermissions('users.manage')
  revokeInvitation(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(revokeInvitationRequestSchema) body: RevokeInvitationRequest,
  ): Promise<InvitationSummary> {
    return this.invitations.revoke(auth, params.id, body.reason);
  }

  // ---- Activation (public, token-authenticated) -----------------------------------------

  @Public()
  @Post('activation/verify')
  @HttpCode(200)
  verifyActivation(
    @ValidatedBody(tokenRequestSchema) body: TokenRequest,
  ): Promise<ActivationPreviewResponse> {
    this.rateLimit.enforce(getRequestContext()?.ipAddress);
    return this.invitations.preview(body.token);
  }

  @Public()
  @Post('activation/complete')
  @HttpCode(200)
  async completeActivation(
    @ValidatedBody(completeActivationRequestSchema) body: CompleteActivationRequest,
  ): Promise<ActivationCompletedResponse> {
    this.rateLimit.enforce(getRequestContext()?.ipAddress);
    const { email } = await this.invitations.accept(body);
    return { activated: true, email };
  }

  // ---- Password resets ------------------------------------------------------------------

  @Post('password-resets')
  @HttpCode(201)
  @RequirePermissions('users.manage')
  issuePasswordReset(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(issuePasswordResetRequestSchema) body: IssuePasswordResetRequest,
  ): Promise<PasswordResetIssuedResponse> {
    return this.resets.issue(auth, body);
  }

  @Public()
  @Post('password-reset/verify')
  @HttpCode(200)
  verifyPasswordReset(
    @ValidatedBody(tokenRequestSchema) body: TokenRequest,
  ): Promise<PasswordResetPreviewResponse> {
    this.rateLimit.enforce(getRequestContext()?.ipAddress);
    return this.resets.preview(body.token);
  }

  @Public()
  @Post('password-reset/complete')
  @HttpCode(200)
  async completePasswordReset(
    @ValidatedBody(completePasswordResetRequestSchema) body: CompletePasswordResetRequest,
  ): Promise<PasswordResetCompletedResponse> {
    this.rateLimit.enforce(getRequestContext()?.ipAddress);
    const { email } = await this.resets.complete(body);
    return { reset: true, email };
  }
}
