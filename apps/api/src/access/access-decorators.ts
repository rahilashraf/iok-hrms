import { SetMetadata } from '@nestjs/common';
import type { PermissionKey } from '@iok/contracts';

export const ACCESS_REQUIREMENT = 'iok:accessRequirement';

/**
 * - `organization`: every listed permission must be held at a scope covering the whole
 *   organisation. The guard enforces it completely.
 * - `resource`: the guard only checks that each permission is held at *some* evaluable
 *   scope; the handler MUST then call `AuthorizationService.assert()` with the concrete
 *   resource target (e.g. a user id for SELF).
 * - `any`: at least ONE of the listed permissions must be held at some evaluable scope
 *   (logical OR). For minimal reference data that several modules' forms need (pickers);
 *   never for records or changes. Phase 2, Batch 2.1.
 */
export type AccessRequirement =
  | {
      readonly kind: 'permissions';
      readonly mode: 'organization' | 'resource' | 'any';
      readonly permissions: readonly PermissionKey[];
    }
  | { readonly kind: 'self-service' };

/** Require ALL listed permissions organisation-wide (logical AND). */
export const RequirePermissions = (...permissions: [PermissionKey, ...PermissionKey[]]) =>
  SetMetadata(ACCESS_REQUIREMENT, {
    kind: 'permissions',
    mode: 'organization',
    permissions,
  } satisfies AccessRequirement);

/**
 * Require ALL listed permissions for a specific resource. The handler must call
 * `AuthorizationService.assert(auth, permission, target)` before acting.
 */
export const RequirePermissionsForResource = (
  ...permissions: [PermissionKey, ...PermissionKey[]]
) =>
  SetMetadata(ACCESS_REQUIREMENT, {
    kind: 'permissions',
    mode: 'resource',
    permissions,
  } satisfies AccessRequirement);

/**
 * Require AT LEAST ONE of the listed permissions, held at any evaluable scope (logical OR).
 * Only for minimal, non-sensitive reference data (e.g. `GET /organization/reference`) and,
 * from Batch 2.7, the informational oversight list of a program (`organization.read` or
 * `workforce.read`; the service requires one of them organization-wide). Every
 * listed permission must be ACTIVE (the route-protection test enforces it), so a reserved
 * permission never opens such a route.
 */
export const RequireAnyPermission = (...permissions: [PermissionKey, ...PermissionKey[]]) =>
  SetMetadata(ACCESS_REQUIREMENT, {
    kind: 'permissions',
    mode: 'any',
    permissions,
  } satisfies AccessRequirement);

/**
 * Any signed-in user may call this route, for their *own* account only (sign-out, own
 * sessions, own effective access). Use sparingly: every other authenticated route must
 * declare permissions. A route with neither is refused (403) by default.
 */
export const SelfService = () =>
  SetMetadata(ACCESS_REQUIREMENT, { kind: 'self-service' } satisfies AccessRequirement);
