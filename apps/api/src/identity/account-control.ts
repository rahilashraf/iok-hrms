import { Injectable } from '@nestjs/common';
import type { ScopeType } from '@iok/contracts';
import { AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { checkDelegation } from '../access/delegation.js';
import type { AuthContext } from '../auth/auth-context.js';
import type { Prisma } from '../generated/prisma/client.js';

export interface ControlledRole {
  readonly roleId: string;
  readonly roleKey: string | null;
  readonly permissions: readonly string[];
  readonly scopeType: ScopeType;
}

export type AccountOperation =
  | 'password_reset'
  | 'user_update'
  | 'deactivate'
  | 'reactivate'
  | 'session_view'
  | 'session_revoke'
  | 'mfa_reset'
  /** Phase 2, Batch 2.5: linking an account to a Person, or unlinking it. */
  | 'account_link'
  | 'account_unlink';

type Reader = Prisma.TransactionClient;

const ROLE_SELECT = {
  id: true,
  key: true,
  permissions: { select: { permissionKey: true } },
} as const;

/**
 * Who may administer whose account.
 *
 * Administering an account (resetting its password, editing it, deactivating or reactivating
 * it, viewing or ending its sessions) is treated like holding its access: the actor must be
 * able to grant every role the account holds, or is about to hold through a pending
 * invitation (the delegation rules of {@link checkDelegation}). So only an Owner administers
 * an Owner, and an Admin cannot administer Payroll Staff. Nobody administers their own
 * account through these operations (they use the self-service endpoints).
 */
@Injectable()
export class AccountControl {
  /**
   * Throws an audited {@link AccessRefusal} unless the actor controls the account: for an
   * active or invited account, its current roles; for a deactivated one, the roles it held
   * when it was deactivated (so deactivation never lowers the bar for administering it).
   */
  async assertControls(
    reader: Reader,
    auth: AuthContext,
    actorGrants: readonly EffectiveGrant[],
    target: { readonly id: string; readonly status: string },
    operation: AccountOperation,
  ): Promise<void> {
    const targetUserId = target.id;
    if (targetUserId === auth.user.id) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'You cannot perform this operation on your own account.',
        {
          action: 'access.escalation_blocked',
          subject: { type: 'user', id: targetUserId },
          details: { reason: 'own_account', operation },
        },
      );
    }
    const roles =
      target.status === 'DEACTIVATED'
        ? await this.rolesAtDeactivation(reader, targetUserId)
        : await this.currentRoles(reader, targetUserId);
    for (const role of roles) {
      const refusal = checkDelegation({
        actorUserId: auth.user.id,
        actorGrants,
        targetUserId,
        role: { key: role.roleKey, permissions: role.permissions },
        scope: role.scopeType,
      });
      if (refusal) {
        throw new AccessRefusal('FORBIDDEN', 'You cannot administer this account.', {
          action: 'access.escalation_blocked',
          subject: { type: 'user', id: targetUserId },
          details: {
            reason: refusal.reason,
            operation,
            roleId: role.roleId,
            roleKey: role.roleKey,
            scopeType: role.scopeType,
            ...(refusal.missingPermissions
              ? { missingPermissions: [...refusal.missingPermissions] }
              : {}),
          },
        });
      }
    }
  }

  /**
   * Every unrevoked grant (including not-yet-valid ones and grants of deactivated roles,
   * which could become effective again) plus the roles of a pending invitation.
   */
  async currentRoles(reader: Reader, userId: string): Promise<ControlledRole[]> {
    const grants = await reader.userRoleGrant.findMany({
      where: { userId, revokedAt: null },
      select: { scopeType: true, role: { select: ROLE_SELECT } },
    });
    const invited = await reader.invitationRole.findMany({
      where: { invitation: { userId, status: 'PENDING' } },
      select: { scopeType: true, role: { select: ROLE_SELECT } },
    });
    return [...grants, ...invited].map(toControlled);
  }

  /**
   * The roles the account held (or was invited with) when it was most recently deactivated:
   * reactivating it must be as restricted as deactivating it was, even though reactivation
   * restores none of them.
   */
  async rolesAtDeactivation(reader: Reader, userId: string): Promise<ControlledRole[]> {
    const lastGrant = await reader.userRoleGrant.findFirst({
      where: { userId, revocationReason: 'ACCOUNT_DEACTIVATED' },
      orderBy: { revokedAt: 'desc' },
      select: { revokedAt: true },
    });
    const lastInvitation = await reader.invitation.findFirst({
      where: { userId, status: 'REVOKED', revocationReason: 'account_deactivated' },
      orderBy: { revokedAt: 'desc' },
      select: { revokedAt: true },
    });
    const times = [lastGrant?.revokedAt, lastInvitation?.revokedAt].filter(
      (t): t is Date => t instanceof Date,
    );
    if (times.length === 0) return [];
    const at = new Date(Math.max(...times.map((t) => t.getTime())));
    const grants = await reader.userRoleGrant.findMany({
      where: { userId, revocationReason: 'ACCOUNT_DEACTIVATED', revokedAt: at },
      select: { scopeType: true, role: { select: ROLE_SELECT } },
    });
    const invited = await reader.invitationRole.findMany({
      where: {
        invitation: {
          userId,
          status: 'REVOKED',
          revocationReason: 'account_deactivated',
          revokedAt: at,
        },
      },
      select: { scopeType: true, role: { select: ROLE_SELECT } },
    });
    return [...grants, ...invited].map(toControlled);
  }
}

function toControlled(row: {
  scopeType: ScopeType;
  role: { id: string; key: string | null; permissions: { permissionKey: string }[] };
}): ControlledRole {
  return {
    roleId: row.role.id,
    roleKey: row.role.key,
    permissions: row.role.permissions.map((p) => p.permissionKey),
    scopeType: row.scopeType,
  };
}
