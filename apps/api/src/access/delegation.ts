import { PERMISSION_BY_KEY, type ScopeType } from '@iok/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { EffectiveGrant } from './authorization.types.js';

/**
 * Every access-control mutation (role definitions, grants, invitations that carry grants,
 * activations that create grants, bootstrap) takes this transaction-scoped advisory lock
 * first, so they run one at a time. Combined with re-reading authority inside the
 * transaction, this prevents stale-permission decisions and concurrent removal of the last
 * active Owner.
 *
 * Global lock order: access-control lock → users → password_credentials → sessions →
 * roles / user_role_grants / invitations.
 */
export const ACCESS_CONTROL_LOCK_KEY = 7_100_410_400n;

/**
 * `exclusive` (default): access-control mutations (grants, roles, invitations, accounts).
 * `shared` (Phase 2): organization and workforce mutations. They do not serialise with each
 * other, but they never interleave with an exclusive access change, so an authority revoked
 * mid-request is either seen (and the change refused) or waits for the change to commit.
 */
export async function lockAccessControl(
  tx: Prisma.TransactionClient,
  mode: 'exclusive' | 'shared' = 'exclusive',
): Promise<void> {
  if (mode === 'shared') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
  }
}

export type DelegationRefusalReason =
  'own_grant' | 'owner_role_requires_owner' | 'exceeds_actor_permissions';

export interface DelegationRefusal {
  readonly reason: DelegationRefusalReason;
  readonly missingPermissions?: readonly string[];
}

/** SELF-only permissions reach only the holder's own data (see {@link checkDelegation}). */
export function isSelfOnly(key: string): boolean {
  const scopes = PERMISSION_BY_KEY.get(key)?.allowedScopes ?? [];
  return scopes.length === 1 && scopes[0] === 'SELF';
}

/**
 * Delegation rules, shared by direct grants/revocations, invitations and invitation
 * acceptance (symmetric, so nobody can give or strip access beyond their own):
 * - never one's own grants;
 * - the OWNER role only by an Owner;
 * - otherwise only roles whose every permission (effective at the grant scope) the actor
 *   holds organisation-wide, so combining roles never yields more than the actor has.
 *   SELF-only permissions are the exception: they only ever reach the grantee's own data.
 *
 * Returns null when allowed. Pure: the caller supplies fresh grants read under the lock.
 */
export function checkDelegation(input: {
  readonly actorUserId: string;
  readonly actorGrants: readonly EffectiveGrant[];
  /** The grantee; null when the account does not exist yet (cannot be the actor). */
  readonly targetUserId: string | null;
  readonly role: { readonly key: string | null; readonly permissions: readonly string[] };
  readonly scope: ScopeType;
}): DelegationRefusal | null {
  if (input.targetUserId === input.actorUserId) return { reason: 'own_grant' };

  const actorOrgPermissions = new Set<string>();
  let actorIsOwner = false;
  for (const grant of input.actorGrants) {
    if (grant.scopeType !== 'ORGANIZATION') continue;
    grant.permissions.forEach((key) => actorOrgPermissions.add(key));
    if (grant.roleKey === 'OWNER') actorIsOwner = true;
  }
  if (input.role.key === 'OWNER' && !actorIsOwner) return { reason: 'owner_role_requires_owner' };

  const missing = input.role.permissions
    .filter((key) => PERMISSION_BY_KEY.get(key)?.allowedScopes.includes(input.scope))
    .filter((key) => !actorOrgPermissions.has(key) && !isSelfOnly(key));
  return missing.length > 0
    ? { reason: 'exceeds_actor_permissions', missingPermissions: missing.sort() }
    : null;
}
