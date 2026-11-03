import { Inject, Injectable, Logger } from '@nestjs/common';
import { type PermissionKey, type ScopeType } from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditThrottle } from '../auth/audit-throttle.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type EffectiveGrant,
  type ResourceTarget,
  SCOPE_RESOLVERS,
  type ScopeResolver,
} from './authorization.types.js';

interface GrantRow {
  grant_id: string;
  role_id: string;
  role_key: string | null;
  role_name: string;
  scope_type: ScopeType;
  scope_id: string | null;
  permissions: string[];
}

type Reader = Pick<PrismaService, '$queryRaw'> | Prisma.TransactionClient;

/**
 * Evaluates permissions. Deny by default:
 *
 * - Only active, unexpired grants of active roles count, at a scope the role may be granted
 *   at, and only for permissions allowed at that scope.
 * - A grant authorises a target only if its scope's resolver says it covers that target.
 *   Scopes without a resolver (Phase 1: DEPARTMENT, PROGRAM, ASSIGNED_PEOPLE) cover nothing.
 * - Grants are read fresh for every request (one statement) and cached only for that
 *   request, so revocations and role changes apply from the next request without signing
 *   out.
 */
@Injectable()
export class AuthorizationService {
  private readonly logger = new Logger(AuthorizationService.name);
  private readonly resolvers: ReadonlyMap<ScopeType, ScopeResolver>;
  private readonly requestCache = new WeakMap<AuthContext, Promise<EffectiveGrant[]>>();
  private readonly deniedAudit = new AuditThrottle(5 * 60_000);
  private readonly warnedScopes = new Set<ScopeType>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    @Inject(SCOPE_RESOLVERS) resolvers: readonly ScopeResolver[],
  ) {
    this.resolvers = new Map(resolvers.map((resolver) => [resolver.scope, resolver]));
  }

  /** The caller's grants for this request (loaded once per request). */
  grantsFor(auth: AuthContext): Promise<EffectiveGrant[]> {
    let grants = this.requestCache.get(auth);
    if (!grants) {
      grants = this.loadGrants(auth.user.id);
      this.requestCache.set(auth, grants);
    }
    return grants;
  }

  /**
   * Load a user's effective grants in one statement. Pass a transaction client to read
   * them inside a transaction (e.g. to re-check an actor's authority under a lock).
   */
  async loadGrants(userId: string, reader: Reader = this.prisma): Promise<EffectiveGrant[]> {
    const now = this.clock.now();
    const rows = await reader.$queryRaw<GrantRow[]>`
      SELECT g.id AS grant_id, r.id AS role_id, r.key AS role_key, r.name::text AS role_name,
             g.scope_type::text AS scope_type, g.scope_id,
             COALESCE(
               array_agg(p.key ORDER BY p.key) FILTER (WHERE g.scope_type = ANY (p.allowed_scopes)),
               '{}'
             )::text[] AS permissions
      FROM user_role_grants g
      JOIN roles r ON r.id = g.role_id AND r.is_active AND g.scope_type = ANY (r.grantable_scopes)
      LEFT JOIN role_permissions rp ON rp.role_id = r.id
      LEFT JOIN permissions p ON p.key = rp.permission_key
      WHERE g.user_id = ${userId}::uuid
        AND g.revoked_at IS NULL
        AND g.valid_from <= ${now}::timestamptz
        AND (g.valid_until IS NULL OR g.valid_until > ${now}::timestamptz)
      GROUP BY g.id, r.id
      ORDER BY g.granted_at`;
    return rows.map((row) => ({
      grantId: row.grant_id,
      roleId: row.role_id,
      roleKey: row.role_key,
      roleName: row.role_name,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      permissions: new Set(row.permissions),
    }));
  }

  /** Whether the caller holds `permission` through a grant whose scope covers `target`. */
  async can(
    auth: AuthContext,
    permission: PermissionKey,
    target: ResourceTarget,
  ): Promise<boolean> {
    return this.grantsCover(await this.grantsFor(auth), auth, permission, target);
  }

  /** Same check over an explicit set of grants (e.g. re-read inside a transaction). */
  async grantsCover(
    grants: readonly EffectiveGrant[],
    auth: AuthContext,
    permission: PermissionKey,
    target: ResourceTarget,
  ): Promise<boolean> {
    for (const grant of grants) {
      if (!grant.permissions.has(permission)) continue;
      const resolver = this.resolverFor(grant.scopeType);
      if (resolver && (await resolver.covers(grant, target, auth))) return true;
    }
    return false;
  }

  /**
   * Whether the caller holds `permission` at any *evaluable* scope. Used by routes whose
   * handler performs the resource-level check itself; never sufficient on its own.
   */
  async holdsAnywhere(auth: AuthContext, permission: PermissionKey): Promise<boolean> {
    const grants = await this.grantsFor(auth);
    return grants.some(
      (grant) =>
        grant.permissions.has(permission) && this.resolverFor(grant.scopeType) !== undefined,
    );
  }

  /** Throw FORBIDDEN (and audit, throttled) unless the caller may act on the target. */
  async assert(
    auth: AuthContext,
    permission: PermissionKey,
    target: ResourceTarget,
  ): Promise<void> {
    if (!(await this.can(auth, permission, target))) {
      await this.recordDenied(auth, [permission], `target:${target.type}`);
      throw forbidden();
    }
  }

  /** Audit a denied privileged operation (at most once per actor/requirement per 5 min). */
  async recordDenied(
    auth: AuthContext,
    permissions: readonly string[],
    where: string,
  ): Promise<void> {
    const key = `${auth.user.id}|${permissions.join(',')}|${where}`;
    if (!this.deniedAudit.shouldRecord(key, this.clock.nowMs())) return;
    await this.audit.record({
      action: 'access.denied',
      outcome: 'DENIED',
      actor: { type: 'USER', userId: auth.user.id },
      details: { required: [...permissions], where },
    });
  }

  private resolverFor(scope: ScopeType): ScopeResolver | undefined {
    const resolver = this.resolvers.get(scope);
    if (!resolver && !this.warnedScopes.has(scope)) {
      this.warnedScopes.add(scope);
      this.logger.warn(
        `No resolver for scope ${scope}: such grants confer nothing until one exists`,
      );
    }
    return resolver;
  }
}

/** The one 403 used for every authorization failure. */
export function forbidden(detail = 'You do not have permission to perform this action.') {
  return new AppException('FORBIDDEN', { detail });
}
