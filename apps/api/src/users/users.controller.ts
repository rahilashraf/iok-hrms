import { Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import {
  type AdminMfaResetRequest,
  adminMfaResetRequestSchema,
  type AdminMfaResetResponse,
  type AdminSession,
  type AdminSessionListResponse,
  type DeactivateUserResponse,
  idParamsSchema,
  type ReactivateUserResponse,
  type RevokeUserSessionsResponse,
  type UpdateUserRequest,
  updateUserRequestSchema,
  type UserDetail,
  type ReactivateUserRequest,
  reactivateUserRequestSchema,
  type UserLifecycleRequest,
  userLifecycleRequestSchema,
  type UserListQuery,
  userListQuerySchema,
  type UserListResponse,
  type UserSessionParams,
  userSessionParamsSchema,
} from '@iok/contracts';
import { RequirePermissions, RequirePermissionsForResource } from '../access/access-decorators.js';
import { AuthorizationService } from '../access/authorization.service.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { UsersService } from './users.service.js';

/**
 * User administration. The directory needs `users.read` (organisation-wide for the list;
 * SELF-scoped holders can read only their own account). Every change needs `users.manage`
 * and control over the target account, re-checked inside a locked transaction. One's own
 * account is managed through `/auth/*` (sessions, password change), not here.
 */
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly authz: AuthorizationService,
  ) {}

  @Get()
  @RequirePermissions('users.read')
  list(@ValidatedQuery(userListQuerySchema) query: UserListQuery): Promise<UserListResponse> {
    return this.users.list(query);
  }

  @Get(':id')
  @RequirePermissionsForResource('users.read')
  async detail(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
  ): Promise<UserDetail> {
    await this.authz.assert(auth, 'users.read', { type: 'user', userId: params.id });
    return this.users.detail(auth, params.id);
  }

  @Patch(':id')
  @RequirePermissions('users.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(updateUserRequestSchema) body: UpdateUserRequest,
  ): Promise<UserDetail> {
    return this.users.update(auth, params.id, body);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @RequirePermissions('users.manage', 'roles.assign')
  deactivate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(userLifecycleRequestSchema) body: UserLifecycleRequest,
  ): Promise<DeactivateUserResponse> {
    return this.users.deactivate(auth, params.id, body.reason);
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  @RequirePermissions('users.manage')
  reactivate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(reactivateUserRequestSchema) body: ReactivateUserRequest,
  ): Promise<ReactivateUserResponse> {
    return this.users.reactivate(auth, params.id, body.reason, body.identityVerification);
  }

  @Get(':id/sessions')
  @RequirePermissions('users.manage')
  sessions(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
  ): Promise<AdminSessionListResponse> {
    return this.users.listSessions(auth, params.id);
  }

  @Post(':id/sessions/revoke-all')
  @HttpCode(200)
  @RequirePermissions('users.manage')
  revokeAllSessions(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(userLifecycleRequestSchema) body: UserLifecycleRequest,
  ): Promise<RevokeUserSessionsResponse> {
    return this.users.revokeAllSessions(auth, params.id, body.reason);
  }

  @Post(':id/sessions/:sessionId/revoke')
  @HttpCode(200)
  @RequirePermissions('users.manage')
  revokeSession(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(userSessionParamsSchema) params: UserSessionParams,
    @ValidatedBody(userLifecycleRequestSchema) body: UserLifecycleRequest,
  ): Promise<AdminSession> {
    return this.users.revokeSession(auth, params.id, params.sessionId, body.reason);
  }

  @Post(':id/mfa/reset')
  @HttpCode(200)
  @RequirePermissions('users.manage')
  resetMfa(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(adminMfaResetRequestSchema) body: AdminMfaResetRequest,
  ): Promise<AdminMfaResetResponse> {
    return this.users.resetMfa(auth, params.id, body.reason, body.identityVerification);
  }
}
