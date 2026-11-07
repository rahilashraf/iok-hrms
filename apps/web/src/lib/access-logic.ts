import { GRANTABLE_SCOPE_TYPES, type Permission, type Role, type ScopeType } from '@iok/contracts';

/**
 * Pure access-administration logic for the grant dialog and the role editor (Phase 2, Batch
 * 2.9). Display and form preparation only: the API validates every scope, anchor, delegation
 * and permission again.
 */

const GRANTABLE: readonly string[] = GRANTABLE_SCOPE_TYPES;

/** Scopes a role can be granted at through the access API (never DEPARTMENT, decision P35). */
export function grantableScopesOf(role: Pick<Role, 'grantableScopes'>): ScopeType[] {
  return role.grantableScopes.filter((s) => GRANTABLE.includes(s));
}

/** Roles that can be granted: active, Owner only by an Owner, and grantable at some scope. */
export function grantableRoles(roles: readonly Role[], isOwner: boolean): Role[] {
  return roles.filter(
    (role) =>
      role.isActive && (role.key !== 'OWNER' || isOwner) && grantableScopesOf(role).length > 0,
  );
}

/**
 * Whether the ASSIGNED_PEOPLE scope can be offered for an account. The API derives the anchor
 * from the account's own live link to a Person; the UI only knows a linked Person when the
 * caller may see it (`person` is null otherwise, exactly as for an unlinked account), so the
 * option is offered only then. The API still refuses an unlinked or inactive Person (`409`).
 */
export function assignedPeopleAvailability(person: { id: string; displayName: string } | null): {
  available: boolean;
  explanation: string;
} {
  return person
    ? {
        available: true,
        explanation: `Covers the people ${person.displayName} currently supervises. HRMS works this out from the account’s linked person and keeps it up to date.`,
      }
    : {
        available: false,
        explanation:
          'Available only when this account is linked to an active person you can see. The account is not linked, or its person is not visible to you.',
      };
}

/**
 * Why a permission cannot be part of a role with these scopes, or null. A permission is usable
 * only at the scopes it allows (PERMISSIONS-AND-SCOPES §1); the API refuses a role containing
 * a permission usable at none of the role's scopes.
 */
export function permissionUnavailable(
  permission: Permission,
  scopes: readonly ScopeType[],
  holdsOrg: (key: string) => boolean,
  scopeName: (scope: ScopeType) => string,
): string | null {
  if (!permission.delegable) return 'Owner only: cannot be part of a custom role.';
  if (!permission.allowedScopes.some((s) => scopes.includes(s))) {
    const allowed = permission.allowedScopes.filter((s) => GRANTABLE.includes(s));
    return `Not usable at the chosen scopes (allowed: ${
      allowed.map((s) => scopeName(s).toLowerCase()).join(', ') || 'later phases'
    }).`;
  }
  if (!holdsOrg(permission.key)) return 'You do not hold this permission organisation-wide.';
  return null;
}

/**
 * For a usable permission, the chosen scopes at which it has no effect (shown as a note so a
 * role that mixes scopes is not misleading), or an empty list.
 */
export function ineffectiveScopes(
  permission: Pick<Permission, 'allowedScopes'>,
  scopes: readonly ScopeType[],
): ScopeType[] {
  return scopes.filter((s) => !permission.allowedScopes.includes(s));
}

export interface RoleChanges {
  readonly name?: string;
  readonly description?: string | null;
  readonly permissionKeys?: string[];
  readonly grantableScopes?: ScopeType[];
  readonly addedScopes: ScopeType[];
  readonly removedScopes: ScopeType[];
  readonly addedPermissions: string[];
  readonly removedPermissions: string[];
  /** Scopes the role holds that this editor cannot send back (e.g. DEPARTMENT). */
  readonly droppedUnsupported: ScopeType[];
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/**
 * The PATCH body for an edited role: only the fields that changed, so nothing the editor does
 * not show (or cannot send, such as an inert DEPARTMENT scope) is overwritten by a save that
 * did not touch it. This fixes the Batch 2.8 limitation where saving any change re-sent only
 * the organisation and own-records scopes.
 */
export function roleChanges(
  role: Pick<Role, 'name' | 'description' | 'permissions' | 'grantableScopes'>,
  next: {
    name: string;
    description: string;
    permissionKeys: readonly string[];
    scopes: readonly ScopeType[];
  },
): RoleChanges {
  const name = next.name.trim();
  const description = next.description.trim() || null;
  const original = grantableScopesOf(role);
  const scopesChanged = !sameSet(original, next.scopes);
  const permissionsChanged = !sameSet(role.permissions, next.permissionKeys);
  return {
    ...(name !== role.name ? { name } : {}),
    ...(description !== (role.description ?? null) ? { description } : {}),
    ...(permissionsChanged ? { permissionKeys: [...next.permissionKeys].sort() } : {}),
    ...(scopesChanged ? { grantableScopes: [...next.scopes] } : {}),
    addedScopes: next.scopes.filter((s) => !original.includes(s)),
    removedScopes: original.filter((s) => !next.scopes.includes(s)),
    addedPermissions: next.permissionKeys.filter((k) => !role.permissions.includes(k)).sort(),
    removedPermissions: role.permissions.filter((k) => !next.permissionKeys.includes(k)).sort(),
    droppedUnsupported: scopesChanged
      ? role.grantableScopes.filter((s) => !GRANTABLE.includes(s))
      : [],
  };
}

/** Whether a role change alters who can do what (and so needs an explicit confirmation). */
export function isConsequential(changes: RoleChanges): boolean {
  return changes.permissionKeys !== undefined || changes.grantableScopes !== undefined;
}

/** A grant's scope in words: "Whole organisation", "Program: School", "People they supervise". */
export function grantScopeText(
  grant: { scopeType: ScopeType; scopeLabel?: string | undefined },
  scopeName: (scope: ScopeType) => string,
): string {
  if (grant.scopeType === 'PROGRAM') {
    return grant.scopeLabel ? `Program: ${grant.scopeLabel}` : 'Program';
  }
  return grant.scopeLabel ?? scopeName(grant.scopeType);
}
