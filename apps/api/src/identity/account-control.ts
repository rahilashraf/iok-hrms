import { Injectable } from '@nestjs/common';
import type { IdentityVerification, ScopeType } from '@iok/contracts';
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
  | 'account_unlink'
  /** Phase 2, Batch 2.13 (B13-6): reissuing a pending invitation hands over the account too. */
  | 'invitation_reissue'
  /** B13-6 re-review F1: a new invitation for an existing INVITED account hands it over too. */
  | 'invitation_create';

/**
 * Operations that can make an account usable by whoever performs them (a one-time link or a
 * cleared second factor). Decision B13-6 (approved 2026-11-08): for an account linked to a
 * Person they also need organization-wide `workforce.read_protected`, because whoever can make a
 * linked account usable can read that Person's protected details and self-visible documents
 * through `/me`.
 */
export const RECOVERY_OPERATIONS: ReadonlySet<AccountOperation> = new Set<AccountOperation>([
  'password_reset',
  'mfa_reset',
  'reactivate',
  'invitation_reissue',
  'invitation_create',
]);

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
/**
 * Organization-wide `workforce.read_protected`: the authority B13-1 requires to link an account
 * and B13-6 requires to recover a linked one. Decision B13-8 calls a one-time link "trusted"
 * when its issuer held it.
 */
export function holdsProtectedAuthority(grants: readonly EffectiveGrant[]): boolean {
  return grants.some(
    (g) => g.scopeType === 'ORGANIZATION' && g.permissions.has('workforce.read_protected'),
  );
}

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
    verification?: IdentityVerification,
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
    if (RECOVERY_OPERATIONS.has(operation)) {
      await this.assertRecoveryAuthority(
        reader,
        actorGrants,
        targetUserId,
        operation,
        verification,
      );
    }
  }

  /**
   * Decision B13-6: refuses a recovery operation on an account linked to a Person unless the
   * actor holds `workforce.read_protected` organization-wide. Runs inside the caller's
   * transaction, before any token is created, so a refusal leaves no usable credential behind.
   * Audited (`access.escalation_blocked`, `linked_account_recovery`); no secret is logged.
   */
  async assertRecoveryAuthority(
    reader: Reader,
    actorGrants: readonly EffectiveGrant[],
    targetUserId: string,
    operation: AccountOperation,
    verification?: IdentityVerification,
  ): Promise<void> {
    const rows = await reader.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${targetUserId}::uuid`;
    if (!rows[0]?.person_id) return;
    if (holdsProtectedAuthority(actorGrants)) {
      // Decision B13-7: an operator-generated link is not proof of identity. The operator must
      // record how they verified the account holder before any replacement credential exists.
      if (verification) return;
      throw new AccessRefusal(
        'VALIDATION_FAILED',
        'Verify the account holder’s identity before recovering an account that belongs to a person on record, and record how you verified it.',
        {
          action: 'access.escalation_blocked',
          subject: { type: 'user', id: targetUserId },
          details: { reason: 'identity_verification_required', operation },
        },
        {
          errors: [
            {
              location: 'body',
              path: 'identityVerification',
              code: 'required',
              message: 'Record how the account holder’s identity was verified',
            },
          ],
        },
      );
    }
    throw new AccessRefusal(
      'FORBIDDEN',
      'This account belongs to a person on record. Recovering it also requires permission to read protected personal details.',
      {
        action: 'access.escalation_blocked',
        subject: { type: 'user', id: targetUserId },
        details: {
          reason: 'linked_account_recovery',
          operation,
          required: ['workforce.read_protected'],
        },
      },
    );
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
