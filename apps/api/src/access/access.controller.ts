import { Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import {
  type CreateGrantRequest,
  createGrantRequestSchema,
  type CreateRoleRequest,
  createRoleRequestSchema,
  type EffectiveAccessResponse,
  type Grant,
  idParamsSchema,
  type Role,
  type RoleLifecycleRequest,
  roleLifecycleRequestSchema,
  type RevokeGrantRequest,
  revokeGrantRequestSchema,
  type UpdateRoleRequest,
  updateRoleRequestSchema,
  userIdParamsSchema,
} from '@iok/contracts';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedBody, ValidatedParams } from '../common/validation/zod-validation.pipe.js';
import {
  RequirePermissions,
  RequirePermissionsForResource,
  SelfService,
} from './access-decorators.js';
import { AccessService } from './access.service.js';
import { AuthorizationService } from './authorization.service.js';

/**
 * Role and permission administration (no user administration: Batch 6).
 * Every route declares its requirement; mutations re-check authority inside a locked
 * transaction (see AccessService).
 */
@Controller('access')
export class AccessController {
  constructor(
    private readonly access: AccessService,
    private readonly authz: AuthorizationService,
  ) {}

  @Get('me')
  @SelfService()
  me(@CurrentAuth() auth: AuthContext): Promise<EffectiveAccessResponse> {
    return this.access.effectiveAccess(auth);
  }

  @Get('permissions')
  @RequirePermissions('roles.read')
  async permissions() {
    return { permissions: await this.access.listPermissions() };
  }

  @Get('roles')
  @RequirePermissions('roles.read')
  async roles(): Promise<{ roles: Role[] }> {
    return { roles: await this.access.listRoles() };
  }

  @Get('roles/:id')
  @RequirePermissions('roles.read')
  role(@ValidatedParams(idParamsSchema) params: { id: string }): Promise<Role> {
    return this.access.getRole(params.id);
  }

  @Post('roles')
  @HttpCode(201)
  @RequirePermissions('roles.manage')
  createRole(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createRoleRequestSchema) body: CreateRoleRequest,
  ): Promise<Role> {
    return this.access.createRole(auth, body);
  }

  @Patch('roles/:id')
  @RequirePermissions('roles.manage')
  updateRole(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(updateRoleRequestSchema) body: UpdateRoleRequest,
  ): Promise<Role> {
    return this.access.updateRole(auth, params.id, body);
  }

  @Post('roles/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('roles.manage')
  deactivateRole(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(roleLifecycleRequestSchema) body: RoleLifecycleRequest,
  ): Promise<Role> {
    return this.access.setRoleActive(auth, params.id, false, body.reason);
  }

  @Post('roles/:id/activate')
  @HttpCode(200)
  @RequirePermissions('roles.manage')
  activateRole(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(roleLifecycleRequestSchema) body: RoleLifecycleRequest,
  ): Promise<Role> {
    return this.access.setRoleActive(auth, params.id, true, body.reason);
  }

  /** Organisation-wide `grants.read`, or SELF-scoped `grants.read` for one's own grants. */
  @Get('users/:userId/grants')
  @RequirePermissionsForResource('grants.read')
  async userGrants(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(userIdParamsSchema) params: { userId: string },
  ): Promise<{ grants: Grant[] }> {
    await this.authz.assert(auth, 'grants.read', { type: 'user', userId: params.userId });
    return { grants: await this.access.listUserGrants(params.userId) };
  }

  @Post('grants')
  @HttpCode(201)
  @RequirePermissions('roles.assign')
  createGrant(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createGrantRequestSchema) body: CreateGrantRequest,
  ): Promise<Grant> {
    return this.access.createGrant(auth, body);
  }

  @Post('grants/:id/revoke')
  @HttpCode(200)
  @RequirePermissions('roles.assign')
  revokeGrant(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) params: { id: string },
    @ValidatedBody(revokeGrantRequestSchema) body: RevokeGrantRequest,
  ): Promise<Grant> {
    return this.access.revokeGrant(auth, params.id, body.reason);
  }
}
