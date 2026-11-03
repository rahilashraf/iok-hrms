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
