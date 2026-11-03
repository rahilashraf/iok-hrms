import type { EffectiveGrant } from '../../access/authorization.types.js';

/** Built-in roles that always require MFA (decision Q2), whatever their permissions. */
export const MFA_REQUIRED_ROLE_KEYS: ReadonlySet<string> = new Set([
  'OWNER',
  'ADMIN',
  'PAYROLL_STAFF',
]);

/**
 * Whether the account's **currently effective** grants require MFA.
 *
 * - Any grant of a built-in privileged role (Owner, Admin, Payroll Staff) requires it.
 * - Any grant conferring a permission beyond the holder's own data (a non-SELF scope)
 *   requires it, so a custom role can never be a password-only route to other people's
 *   data, whatever it is called. This is also the extension point for future privileged
 *   custom roles: they require MFA automatically.
 * - SELF-only access (the Employee role) does not: employees are not forced to enrol.
 *
 * An additional Employee grant never lowers the requirement: one requiring grant suffices.
 */
export function mfaRequiredByGrants(grants: readonly EffectiveGrant[]): boolean {
  return grants.some(
    (grant) =>
      (grant.roleKey !== null && MFA_REQUIRED_ROLE_KEYS.has(grant.roleKey)) ||
      (grant.scopeType !== 'SELF' && grant.permissions.size > 0),
  );
}
