import { Injectable } from '@nestjs/common';
import {
  type CreateGrantRequest,
  type CreateRoleRequest,
  type EffectiveAccessResponse,
  type Grant,
  type Permission,
  PERMISSION_BY_KEY,
  type PermissionKey,
  type Role,
  type ScopeType,
  type UpdateRoleRequest,
} from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException, type AppExceptionOptions } from '../common/errors/app-exception.js';
import type { ErrorCode } from '@iok/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuthorizationService } from './authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from './authorization.types.js';

/**
 * Every access-control mutation (role definitions, grants) takes this transaction-scoped
 * advisory lock first, so they run one at a time. Combined with re-reading the actor's
 * authority inside the transaction, this prevents stale-permission decisions (an actor whose
 * authority was just revoked) and concurrent removal of the last active Owner.
 *
 * Global lock order: access-control lock → users → password_credentials → sessions → roles /
 * user_role_grants. Future operations that change users AND grants (e.g. deactivating an
 * Owner, Batch 6) must take this lock first.
 */
export const ACCESS_CONTROL_LOCK_KEY = 7_100_410_400n;

/** A refusal decided inside a transaction; audited after the rollback, then thrown. */
class AccessRefusal extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string,
    readonly audit?: {
      action: string;
      details: Record<string, unknown>;
      subject?: { type: string; id: string };
    },
    readonly options: AppExceptionOptions = {},
  ) {
    super(detail);
    this.name = 'AccessRefusal';
  }
}

const ROLE_SELECT = {
  id: true,
  key: true,
  name: true,
  description: true,
  kind: true,
  isActive: true,
  grantableScopes: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  permissions: { select: { permissionKey: true }, orderBy: { permissionKey: 'asc' } },
} as const satisfies Prisma.RoleSelect;

type RoleRow = Prisma.RoleGetPayload<{ select: typeof ROLE_SELECT }>;

function toRole(row: RoleRow): Role {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    kind: row.kind,
    isActive: row.isActive,
    grantableScopes: row.grantableScopes,
    permissions: row.permissions.map((p) => p.permissionKey),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class AccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async listPermissions(): Promise<Permission[]> {
    const rows = await this.prisma.permission.findMany({ orderBy: { key: 'asc' } });
    return rows.map((row) => ({
      key: row.key,
      resource: row.resource,
      action: row.action,
      description: row.description,
      allowedScopes: row.allowedScopes,
      sensitivity: row.sensitivity,
      delegable: row.delegable,
      status: row.status,
    }));
  }

  async listRoles(): Promise<Role[]> {
    const rows = await this.prisma.role.findMany({
      select: ROLE_SELECT,
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    });
    return rows.map(toRole);
  }

  async getRole(id: string): Promise<Role> {
    const row = await this.prisma.role.findUnique({ where: { id }, select: ROLE_SELECT });
    if (!row) throw new AppException('NOT_FOUND', { detail: 'No role with this ID.' });
    return toRole(row);
  }

  async listUserGrants(userId: string): Promise<Grant[]> {
    const rows = await this.prisma.userRoleGrant.findMany({
      where: { userId },
      orderBy: { grantedAt: 'desc' },
      include: { role: { select: { key: true, name: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      roleId: row.roleId,
      roleKey: row.role.key,
      roleName: row.role.name,
      scopeType: row.scopeType,
      scopeId: row.scopeId,
      validFrom: row.validFrom.toISOString(),
      validUntil: row.validUntil?.toISOString() ?? null,
      grantedAt: row.grantedAt.toISOString(),
      grantedById: row.grantedById,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      revokedById: row.revokedById,
    }));
  }

  async effectiveAccess(auth: AuthContext): Promise<EffectiveAccessResponse> {
    const grants = await this.authz.grantsFor(auth);
    const scopes = new Map<string, Set<ScopeType>>();
    for (const grant of grants) {
      for (const key of grant.permissions) {
        const set = scopes.get(key) ?? new Set<ScopeType>();
        set.add(grant.scopeType);
        scopes.set(key, set);
      }
    }
    return {
      roles: grants.map((g) => ({
        roleId: g.roleId,
        key: g.roleKey,
        name: g.roleName,
        scopeType: g.scopeType,
        scopeId: g.scopeId,
      })),
      permissions: [...scopes.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, set]) => ({ key, scopes: [...set].sort() })),
    };
  }

  // -------------------------------------------------------------------------
  // Custom role definitions (roles.manage: built-in OWNER only, non-delegable)
  // -------------------------------------------------------------------------

  async createRole(auth: AuthContext, input: CreateRoleRequest): Promise<Role> {
    this.assertPermissionsUsable(input.permissionKeys, input.grantableScopes);
    return this.mutate(auth, 'roles.manage', async (tx, actorGrants) => {
      await this.assertCanDefine(tx, auth, actorGrants, input.permissionKeys);
      if (await tx.role.findUnique({ where: { name: input.name }, select: { id: true } })) {
        throw new AccessRefusal('CONFLICT', 'A role with this name already exists.');
      }
      const role = await tx.role.create({
        data: {
          name: input.name,
          description: input.description ?? null,
          kind: 'CUSTOM',
          grantableScopes: [...input.grantableScopes],
          createdById: auth.user.id,
          updatedById: auth.user.id,
          permissions: { create: input.permissionKeys.map((permissionKey) => ({ permissionKey })) },
        },
        select: ROLE_SELECT,
      });
      await this.audit.record(
        {
          action: 'access.role.created',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'role', id: role.id },
          details: {
            name: role.name,
            permissionKeys: [...input.permissionKeys].sort(),
            grantableScopes: [...input.grantableScopes],
          },
        },
        tx,
      );
      return toRole(role);
    });
  }

  async updateRole(auth: AuthContext, roleId: string, input: UpdateRoleRequest): Promise<Role> {
    return this.mutate(auth, 'roles.manage', async (tx, actorGrants) => {
      const current = await this.loadCustomRole(tx, roleId);
      if (current.version !== input.version) {
        throw new AccessRefusal(
          'CONFLICT',
          'The role was changed by someone else. Reload and try again.',
        );
      }
      const permissionKeys =
        input.permissionKeys ?? current.permissions.map((p) => p.permissionKey);
      const grantableScopes = input.grantableScopes ?? current.grantableScopes;
      this.assertPermissionsUsable(permissionKeys, grantableScopes);

      const before = new Set(current.permissions.map((p) => p.permissionKey));
      const added = permissionKeys.filter((key) => !before.has(key));
      const removed = [...before].filter((key) => !permissionKeys.includes(key as PermissionKey));
      // Only *added* permissions extend what holders can do: those must be delegable by the actor.
      await this.assertCanDefine(tx, auth, actorGrants, added as PermissionKey[]);

      if (input.name && input.name !== current.name) {
        const clash = await tx.role.findUnique({
          where: { name: input.name },
          select: { id: true },
        });
        if (clash && clash.id !== roleId) {
          throw new AccessRefusal('CONFLICT', 'A role with this name already exists.');
        }
      }

      const updated = await tx.role.updateMany({
        where: { id: roleId, version: input.version },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.grantableScopes !== undefined
            ? { grantableScopes: [...input.grantableScopes] }
            : {}),
          updatedById: auth.user.id,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) {
        throw new AccessRefusal(
          'CONFLICT',
          'The role was changed by someone else. Reload and try again.',
        );
      }
      if (removed.length > 0) {
        await tx.rolePermission.deleteMany({ where: { roleId, permissionKey: { in: removed } } });
      }
      if (added.length > 0) {
        await tx.rolePermission.createMany({
          data: added.map((permissionKey) => ({ roleId, permissionKey })),
        });
      }

      const role = await tx.role.findUniqueOrThrow({ where: { id: roleId }, select: ROLE_SELECT });
      await this.audit.record(
        {
          action: 'access.role.updated',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'role', id: roleId },
          details: {
            changedFields: Object.keys(input)
              .filter((k) => k !== 'version')
              .sort(),
            addedPermissions: added.sort(),
            removedPermissions: removed.sort(),
            ...(input.grantableScopes ? { grantableScopes: [...input.grantableScopes] } : {}),
            version: role.version,
          },
        },
        tx,
      );
      return toRole(role);
    });
  }

  /** Deactivated roles keep their grants but confer nothing until reactivated. */
  async setRoleActive(
    auth: AuthContext,
    roleId: string,
    active: boolean,
    reason: string,
  ): Promise<Role> {
    return this.mutate(auth, 'roles.manage', async (tx) => {
      const current = await this.loadCustomRole(tx, roleId);
      if (current.isActive === active) {
        throw new AccessRefusal(
          'CONFLICT',
          active ? 'The role is already active.' : 'The role is already inactive.',
        );
      }
      await tx.role.update({
        where: { id: roleId },
        data: { isActive: active, updatedById: auth.user.id, version: { increment: 1 } },
      });
      const role = await tx.role.findUniqueOrThrow({ where: { id: roleId }, select: ROLE_SELECT });
      await this.audit.record(
        {
          action: active ? 'access.role.activated' : 'access.role.deactivated',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'role', id: roleId },
          reason,
          details: { name: role.name, version: role.version },
        },
        tx,
      );
      return toRole(role);
    });
  }

  // -------------------------------------------------------------------------
  // Grants (roles.assign, within the granter's own permissions)
  // -------------------------------------------------------------------------

  async createGrant(auth: AuthContext, input: CreateGrantRequest): Promise<Grant> {
    const now = this.clock.now();
    const validUntil = input.validUntil ? new Date(input.validUntil) : null;
    if (validUntil && validUntil <= now) {
      throw validation('validUntil', 'must be in the future');
    }

    const grantId = await this.mutate(auth, 'roles.assign', async (tx, actorGrants) => {
      const role = await tx.role.findUnique({
        where: { id: input.roleId },
        select: {
          id: true,
          key: true,
          name: true,
          isActive: true,
          grantableScopes: true,
          permissions: { select: { permissionKey: true } },
        },
      });
      if (!role) throw new AccessRefusal('NOT_FOUND', 'No role with this ID.');
      if (!role.isActive)
        throw new AccessRefusal('CONFLICT', 'The role is inactive and cannot be granted.');
      if (!role.grantableScopes.includes(input.scopeType)) {
        throw new AccessRefusal(
          'VALIDATION_FAILED',
          'The role cannot be granted at this scope.',
          undefined,
          {
            errors: [
              {
                location: 'body',
                path: 'scopeType',
                code: 'scope_not_grantable',
                message: `This role can be granted at: ${role.grantableScopes.join(', ')}`,
              },
            ],
          },
        );
      }
      if (role.key === 'OWNER' && validUntil) {
        throw new AccessRefusal(
          'VALIDATION_FAILED',
          'Owner grants cannot be temporary.',
          undefined,
          {
            errors: [
              {
                location: 'body',
                path: 'validUntil',
                code: 'not_allowed',
                message: 'Owner grants cannot be temporary',
              },
            ],
          },
        );
      }

      const user = await tx.user.findUnique({
        where: { id: input.userId },
        select: { id: true, status: true },
      });
      if (!user) throw new AccessRefusal('NOT_FOUND', 'No user with this ID.');
      if (user.status === 'DEACTIVATED') {
        throw new AccessRefusal('CONFLICT', 'Roles cannot be granted to a deactivated account.');
      }

      this.assertDelegation(auth, actorGrants, input.userId, role, input.scopeType, 'grant');

      const duplicate = await tx.userRoleGrant.findFirst({
        where: {
          userId: input.userId,
          roleId: role.id,
          scopeType: input.scopeType,
          scopeId: null,
          revokedAt: null,
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new AccessRefusal('CONFLICT', 'The user already holds this role at this scope.');
      }

      const grant = await tx.userRoleGrant.create({
        data: {
          userId: input.userId,
          roleId: role.id,
          scopeType: input.scopeType,
          scopeId: null,
          validFrom: now,
          validUntil,
          grantedAt: now,
          grantedById: auth.user.id,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'access.grant.created',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: input.userId },
          ...(input.reason ? { reason: input.reason } : {}),
          details: {
            grantId: grant.id,
            roleId: role.id,
            roleKey: role.key,
            scopeType: input.scopeType,
            temporary: validUntil !== null,
          },
        },
        tx,
      );
      return grant.id;
    });
    return this.getGrant(grantId);
  }

  async revokeGrant(auth: AuthContext, grantId: string, reason: string): Promise<Grant> {
    await this.mutate(auth, 'roles.assign', async (tx, actorGrants) => {
      const grant = await tx.userRoleGrant.findUnique({
        where: { id: grantId },
        select: {
          id: true,
          userId: true,
          scopeType: true,
          revokedAt: true,
          role: {
            select: {
              id: true,
              key: true,
              name: true,
              isActive: true,
              grantableScopes: true,
              permissions: { select: { permissionKey: true } },
            },
          },
        },
      });
      if (!grant || grant.revokedAt)
        throw new AccessRefusal('NOT_FOUND', 'No active grant with this ID.');

      this.assertDelegation(auth, actorGrants, grant.userId, grant.role, grant.scopeType, 'revoke');

      if (grant.role.key === 'OWNER' && grant.scopeType === 'ORGANIZATION') {
        const otherActiveOwners = await tx.userRoleGrant.count({
          where: {
            id: { not: grant.id },
            revokedAt: null,
            scopeType: 'ORGANIZATION',
            role: { key: 'OWNER' },
            user: { status: 'ACTIVE' },
          },
        });
        if (otherActiveOwners === 0) {
          throw new AccessRefusal('CONFLICT', 'The last active Owner cannot be removed.', {
            action: 'access.last_owner_blocked',
            subject: { type: 'user', id: grant.userId },
            details: { grantId: grant.id },
          });
        }
      }

      const now = this.clock.now();
      const revoked = await tx.userRoleGrant.updateMany({
        where: { id: grant.id, revokedAt: null },
        data: { revokedAt: now, revokedById: auth.user.id },
      });
      if (revoked.count !== 1)
        throw new AccessRefusal('NOT_FOUND', 'No active grant with this ID.');

      await this.audit.record(
        {
          action: 'access.grant.revoked',
          actor: { type: 'USER', userId: auth.user.id },
          subject: { type: 'user', id: grant.userId },
          reason,
          details: {
            grantId: grant.id,
            roleId: grant.role.id,
            roleKey: grant.role.key,
            scopeType: grant.scopeType,
          },
        },
        tx,
      );
    });
    return this.getGrant(grantId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Run an access-control mutation: lock, re-read the actor's authority inside the
   * transaction (it may have been revoked since the request was authorised), require
   * `permission` organisation-wide, then run `work`. Refusals roll back everything and are
   * audited afterwards (so the audit record survives the rollback).
   */
  private async mutate<T>(
    auth: AuthContext,
    permission: PermissionKey,
    work: (tx: Prisma.TransactionClient, actorGrants: EffectiveGrant[]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
        const actorGrants = await this.authz.loadGrants(auth.user.id, tx);
        if (!(await this.authz.grantsCover(actorGrants, auth, permission, ORGANIZATION_TARGET))) {
          throw new AccessRefusal(
            'FORBIDDEN',
            'You do not have permission to perform this action.',
            {
              action: 'access.denied',
              details: { required: [permission], where: 'transaction' },
            },
          );
        }
        return work(tx, actorGrants);
      });
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      if (error.audit) {
        await this.audit.record({
          action: error.audit.action,
          outcome: 'DENIED',
          actor: { type: 'USER', userId: auth.user.id },
          ...(error.audit.subject ? { subject: error.audit.subject } : {}),
          details: error.audit.details,
        });
      }
      throw new AppException(error.code, { detail: error.detail, ...error.options });
    }
  }

  private async getGrant(grantId: string): Promise<Grant> {
    const row = await this.prisma.userRoleGrant.findUniqueOrThrow({
      where: { id: grantId },
      select: { userId: true },
    });
    const grants = await this.listUserGrants(row.userId);
    const grant = grants.find((g) => g.id === grantId);
    if (!grant) throw new AppException('NOT_FOUND');
    return grant;
  }

  private async loadCustomRole(tx: Prisma.TransactionClient, roleId: string) {
    const role = await tx.role.findUnique({
      where: { id: roleId },
      select: { ...ROLE_SELECT, permissions: { select: { permissionKey: true } } },
    });
    if (!role) throw new AccessRefusal('NOT_FOUND', 'No role with this ID.');
    if (role.kind === 'SYSTEM') {
      throw new AccessRefusal('FORBIDDEN', 'Built-in roles cannot be modified.', {
        action: 'access.escalation_blocked',
        subject: { type: 'role', id: roleId },
        details: { reason: 'built_in_role', roleKey: role.key },
      });
    }
    return role;
  }

  /** Every permission must exist and be meaningful at one of the role's scopes. */
  private assertPermissionsUsable(keys: readonly string[], scopes: readonly ScopeType[]): void {
    const unusable = keys.filter((key) => {
      const definition = PERMISSION_BY_KEY.get(key);
      return !definition || !definition.allowedScopes.some((scope) => scopes.includes(scope));
    });
    if (unusable.length > 0) {
      throw validation(
        'permissionKeys',
        `not usable at the role's grantable scopes: ${unusable.sort().join(', ')}`,
      );
    }
  }

  /**
   * Custom roles may contain only delegable permissions (never e.g. `roles.manage`), and only
   * permissions the actor holds organisation-wide (SELF-only permissions excepted).
   */
  private async assertCanDefine(
    _tx: Prisma.TransactionClient,
    auth: AuthContext,
    actorGrants: readonly EffectiveGrant[],
    keys: readonly PermissionKey[],
  ): Promise<void> {
    const nonDelegable = keys.filter((key) => PERMISSION_BY_KEY.get(key)?.delegable === false);
    const notHeld: string[] = [];
    for (const key of keys) {
      if (isSelfOnly(key)) continue; // reaches only the holder's own data (see assertDelegation)
      if (!(await this.authz.grantsCover(actorGrants, auth, key, ORGANIZATION_TARGET))) {
        notHeld.push(key);
      }
    }
    if (nonDelegable.length > 0 || notHeld.length > 0) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'The role would include permissions you cannot delegate.',
        {
          action: 'access.escalation_blocked',
          details: {
            reason: 'role_definition',
            nonDelegable: nonDelegable.sort(),
            notHeld: notHeld.sort(),
          },
        },
      );
    }
  }

  /**
   * Delegation rules for granting AND revoking (symmetric, so nobody can strip access they
   * could not have given):
   * - never one's own grants (no self-elevation, no self-removal);
   * - the OWNER role only by an Owner;
   * - otherwise only roles whose every permission (effective at the grant scope) the actor
   *   holds organisation-wide, so combining roles can never yield more than the actor has.
   */
  private assertDelegation(
    auth: AuthContext,
    actorGrants: readonly EffectiveGrant[],
    targetUserId: string,
    role: { id: string; key: string | null; permissions: readonly { permissionKey: string }[] },
    scope: ScopeType,
    operation: 'grant' | 'revoke',
  ): void {
    const refuse = (reason: string, extra: Record<string, unknown> = {}) =>
      new AccessRefusal('FORBIDDEN', 'You cannot ' + operation + ' this role.', {
        action: 'access.escalation_blocked',
        subject: { type: 'user', id: targetUserId },
        details: {
          reason,
          operation,
          roleId: role.id,
          roleKey: role.key,
          scopeType: scope,
          ...extra,
        },
      });

    if (targetUserId === auth.user.id) throw refuse('own_grant');

    const actorOrgPermissions = new Set<string>();
    let actorIsOwner = false;
    for (const grant of actorGrants) {
      if (grant.scopeType !== 'ORGANIZATION') continue;
      grant.permissions.forEach((key) => actorOrgPermissions.add(key));
      if (grant.roleKey === 'OWNER') actorIsOwner = true;
    }
    if (role.key === 'OWNER' && !actorIsOwner) throw refuse('owner_role_requires_owner');

    const conferred = role.permissions
      .map((p) => p.permissionKey)
      .filter((key) => PERMISSION_BY_KEY.get(key)?.allowedScopes.includes(scope));
    // SELF-only permissions (e.g. leave.request) let the grantee act on their own records and
    // nobody else's, and no one can hold them organisation-wide, so any roles.assign holder
    // may delegate them. Every other permission must be held organisation-wide by the actor.
    const missing = conferred.filter((key) => !actorOrgPermissions.has(key) && !isSelfOnly(key));
    if (missing.length > 0)
      throw refuse('exceeds_actor_permissions', { missingPermissions: missing.sort() });
  }
}

function isSelfOnly(key: string): boolean {
  const scopes = PERMISSION_BY_KEY.get(key)?.allowedScopes ?? [];
  return scopes.length === 1 && scopes[0] === 'SELF';
}

function validation(path: string, message: string): AppException {
  return new AppException('VALIDATION_FAILED', {
    detail: 'The request body is invalid.',
    errors: [{ location: 'body', path, code: 'invalid', message }],
  });
}
