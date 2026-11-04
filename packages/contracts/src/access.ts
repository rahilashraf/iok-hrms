import { z } from 'zod';
import {
  ACTIVE_SCOPE_TYPES,
  PERMISSION_KEYS,
  type PermissionKey,
  SCOPE_TYPES,
} from './permissions.js';

/** Routes are relative to {@link API_BASE_PATH}. */
export const ACCESS_ROUTES = {
  me: '/access/me',
  permissions: '/access/permissions',
  roles: '/access/roles',
  role: (id: string) => `/access/roles/${id}`,
  deactivateRole: (id: string) => `/access/roles/${id}/deactivate`,
  activateRole: (id: string) => `/access/roles/${id}/activate`,
  grants: '/access/grants',
  revokeGrant: (id: string) => `/access/grants/${id}/revoke`,
  userGrants: (userId: string) => `/access/users/${userId}/grants`,
} as const;

export const scopeTypeSchema = z.enum(SCOPE_TYPES);
/** Scopes accepted when granting a role or defining a custom role (Phase 1: decision Q7). */
export const activeScopeTypeSchema = z.enum(ACTIVE_SCOPE_TYPES);
export const permissionKeySchema = z.enum(PERMISSION_KEYS as [PermissionKey, ...PermissionKey[]]);

const isoDateTime = z.iso.datetime({ offset: true });
const reason = z.string().trim().min(1).max(500);

// ---------------------------------------------------------------------------
// Permissions and roles
// ---------------------------------------------------------------------------

export const permissionSchema = z
  .object({
    key: z.string(),
    resource: z.string(),
    action: z.string(),
    description: z.string(),
    allowedScopes: z.array(scopeTypeSchema),
    sensitivity: z.enum(['STANDARD', 'SENSITIVE', 'RESTRICTED']),
    delegable: z.boolean(),
    status: z.enum(['ACTIVE', 'RESERVED']),
  })
  .strict();
export type Permission = z.infer<typeof permissionSchema>;

export const permissionListResponseSchema = z
  .object({ permissions: z.array(permissionSchema) })
  .strict();

export const roleSchema = z
  .object({
    id: z.uuid(),
    /** Stable key for built-in roles (OWNER, ADMIN, EMPLOYEE, PAYROLL_STAFF); null for custom. */
    key: z.string().nullable(),
    name: z.string(),
    description: z.string().nullable(),
    kind: z.enum(['SYSTEM', 'CUSTOM']),
    isActive: z.boolean(),
    grantableScopes: z.array(scopeTypeSchema),
    permissions: z.array(z.string()),
    version: z.number().int().min(1),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type Role = z.infer<typeof roleSchema>;

export const roleListResponseSchema = z.object({ roles: z.array(roleSchema) }).strict();

const roleName = z.string().trim().min(2).max(80);
const roleDescription = z.string().trim().max(500);
const permissionKeys = z
  .array(permissionKeySchema)
  .min(1)
  .max(PERMISSION_KEYS.length)
  .refine((keys) => new Set(keys).size === keys.length, 'must not contain duplicates');
const grantableScopes = z
  .array(activeScopeTypeSchema)
  .min(1)
  .refine((scopes) => new Set(scopes).size === scopes.length, 'must not contain duplicates');

export const createRoleRequestSchema = z
  .object({
    name: roleName,
    description: roleDescription.optional(),
    permissionKeys,
    grantableScopes,
  })
  .strict();
export type CreateRoleRequest = z.infer<typeof createRoleRequestSchema>;

/** Optimistic concurrency: `version` must match the current role version. */
export const updateRoleRequestSchema = z
  .object({
    version: z.number().int().min(1),
    name: roleName.optional(),
    description: roleDescription.nullable().optional(),
    permissionKeys: permissionKeys.optional(),
    grantableScopes: grantableScopes.optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.name !== undefined ||
      body.description !== undefined ||
      body.permissionKeys !== undefined ||
      body.grantableScopes !== undefined,
    'must change at least one field',
  );
export type UpdateRoleRequest = z.infer<typeof updateRoleRequestSchema>;

export const roleLifecycleRequestSchema = z.object({ reason }).strict();
export type RoleLifecycleRequest = z.infer<typeof roleLifecycleRequestSchema>;

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export const grantSchema = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    roleId: z.uuid(),
    roleKey: z.string().nullable(),
    roleName: z.string(),
    scopeType: scopeTypeSchema,
    scopeId: z.uuid().nullable(),
    validFrom: isoDateTime,
    validUntil: isoDateTime.nullable(),
    grantedAt: isoDateTime,
    grantedById: z.uuid().nullable(),
    revokedAt: isoDateTime.nullable(),
    revokedById: z.uuid().nullable(),
    /**
     * REVOKED: explicitly revoked. ACCOUNT_DEACTIVATED: ended by the account's deactivation.
     * ACCOUNT_UNLINKED: an identity-dependent grant ended when the account was unlinked from
     * its Person (Phase 2, Batch 2.5).
     */
    revocationReason: z.enum(['REVOKED', 'ACCOUNT_DEACTIVATED', 'ACCOUNT_UNLINKED']).nullable(),
  })
  .strict();
export type Grant = z.infer<typeof grantSchema>;

export const grantListResponseSchema = z.object({ grants: z.array(grantSchema) }).strict();

/**
 * Grant a role. Phase 1 scopes (ORGANIZATION, SELF) take no `scopeId`.
 * `validUntil` (optional) makes the grant temporary.
 */
export const createGrantRequestSchema = z
  .object({
    userId: z.uuid(),
    roleId: z.uuid(),
    scopeType: activeScopeTypeSchema,
    validUntil: isoDateTime.optional(),
    reason: reason.optional(),
  })
  .strict();
export type CreateGrantRequest = z.infer<typeof createGrantRequestSchema>;

export const revokeGrantRequestSchema = z.object({ reason }).strict();
export type RevokeGrantRequest = z.infer<typeof revokeGrantRequestSchema>;

export const idParamsSchema = z.object({ id: z.uuid() }).strict();
export const userIdParamsSchema = z.object({ userId: z.uuid() }).strict();

// ---------------------------------------------------------------------------
// The caller's own effective access
// ---------------------------------------------------------------------------

export const effectiveAccessResponseSchema = z
  .object({
    roles: z.array(
      z
        .object({
          roleId: z.uuid(),
          key: z.string().nullable(),
          name: z.string(),
          scopeType: scopeTypeSchema,
          scopeId: z.uuid().nullable(),
        })
        .strict(),
    ),
    /** Permission keys with the scopes at which the caller effectively holds them. */
    permissions: z.array(z.object({ key: z.string(), scopes: z.array(scopeTypeSchema) }).strict()),
  })
  .strict();
export type EffectiveAccessResponse = z.infer<typeof effectiveAccessResponseSchema>;
