import type { INestApplication } from '@nestjs/common';
import type { ScopeType, SystemRoleKey } from '@iok/contracts';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createTestUser, type SignedIn, signIn, type TestUser } from './identity.js';

/** Grants start well before any test clock (ManualClock starts 2026-11-03 12:00 UTC). */
const GRANT_VALID_FROM = new Date(Date.UTC(2026, 0, 1));

/**
 * Insert a role grant directly (test fixture only: the API path is AccessService, which
 * enforces delegation rules; fixtures need an Owner to exist before anyone can grant).
 */
export async function grantRole(
  app: INestApplication,
  userId: string,
  role: SystemRoleKey | { id: string },
  scopeType: ScopeType = role === 'EMPLOYEE' ? 'SELF' : 'ORGANIZATION',
  options: { validUntil?: Date; scopeId?: string } = {},
): Promise<string> {
  const prisma = app.get(PrismaService);
  const roleId =
    typeof role === 'string'
      ? (await prisma.role.findUniqueOrThrow({ where: { key: role }, select: { id: true } })).id
      : role.id;
  const grant = await prisma.userRoleGrant.create({
    data: {
      userId,
      roleId,
      scopeType,
      scopeId: options.scopeId ?? null,
      validFrom: GRANT_VALID_FROM,
      validUntil: options.validUntil ?? null,
      grantedAt: GRANT_VALID_FROM,
    },
    select: { id: true },
  });
  return grant.id;
}

export interface Actor {
  readonly user: TestUser;
  readonly session: SignedIn;
}

/** A signed-in synthetic user holding the given built-in roles. */
export async function actorWith(
  app: INestApplication,
  roles: readonly SystemRoleKey[],
  displayName = 'Synthetic Actor',
): Promise<Actor> {
  const user = await createTestUser(app, { displayName });
  for (const role of roles) await grantRole(app, user.id, role);
  return { user, session: await signIn(app, user) };
}

export async function roleId(app: INestApplication, key: SystemRoleKey): Promise<string> {
  const prisma = app.get(PrismaService);
  return (await prisma.role.findUniqueOrThrow({ where: { key }, select: { id: true } })).id;
}

/**
 * A signed-in synthetic user holding one custom ORGANIZATION role with exactly these
 * permissions (fixture only: inserted directly, like {@link grantRole}). Used for the
 * documented recommended roles (HR Officer, Safeguarding Officer…), which are not seeded.
 */
export async function actorWithPermissions(
  app: INestApplication,
  permissions: readonly string[],
  displayName = 'Synthetic Custom Actor',
): Promise<Actor> {
  const prisma = app.get(PrismaService);
  const role = await prisma.role.create({
    data: {
      name: `Fixture role ${Math.random().toString(36).slice(2, 10)}`,
      kind: 'CUSTOM',
      grantableScopes: ['ORGANIZATION'],
      permissions: { create: permissions.map((permissionKey) => ({ permissionKey })) },
    },
    select: { id: true },
  });
  const user = await createTestUser(app, { displayName });
  await grantRole(app, user.id, { id: role.id }, 'ORGANIZATION');
  return { user, session: await signIn(app, user) };
}
