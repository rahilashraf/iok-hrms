import { PERMISSION_BY_KEY, type ScopeType, SYSTEM_ROLES } from '@iok/contracts';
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

/**
 * The ONE delegation exception beyond SELF-only permissions (decision P12b implementation
 * clarification, approved 2026-11-04): the built-in EMPLOYEE role, granted at SELF scope, may
 * be given by an actor who does not hold these permissions, because at SELF scope they reach
 * only the grantee's own records. It is keyed on the built-in role key (the database ties a
 * non-null key to `kind = SYSTEM`, keys are unique, and built-in roles change only by a reviewed
 * migration), so no custom role, other scope or other built-in role can use it.
 */
export const BUILT_IN_SELF_GRANT_EXCEPTIONS: Readonly<Record<string, readonly string[]>> = {
  EMPLOYEE: ['workforce.read_protected', 'documents.read'],
};

/**
 * Whether `key` is covered by {@link BUILT_IN_SELF_GRANT_EXCEPTIONS} for this role and scope:
 * the built-in EMPLOYEE role, at SELF scope, for a permission the code-defined EMPLOYEE role
 * really contains.
 */
export function isBuiltInSelfGrantException(
  role: { readonly key: string | null },
  scope: ScopeType,
  key: string,
): boolean {
  if (scope !== 'SELF' || role.key !== 'EMPLOYEE') return false;
  const builtIn = SYSTEM_ROLES.EMPLOYEE;
  return (
    (builtIn.grantableScopes as readonly string[]).includes('SELF') &&
    (builtIn.permissions as readonly string[]).includes(key) &&
    (BUILT_IN_SELF_GRANT_EXCEPTIONS.EMPLOYEE ?? []).includes(key)
  );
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
 *   SELF-only permissions are the exception: they only ever reach the grantee's own data;
 *   so is {@link BUILT_IN_SELF_GRANT_EXCEPTIONS} (the built-in EMPLOYEE role at SELF scope).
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
    .filter(
      (key) =>
        !actorOrgPermissions.has(key) &&
        !isSelfOnly(key) &&
        !isBuiltInSelfGrantException(input.role, input.scope, key),
    );
  return missing.length > 0
    ? { reason: 'exceeds_actor_permissions', missingPermissions: missing.sort() }
    : null;
}
