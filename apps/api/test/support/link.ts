import type { INestApplication } from '@nestjs/common';
import {
  linkAccountResponseSchema,
  type LinkAccountResponse,
  personDetailSchema,
} from '@iok/contracts';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { type Actor, grantRole } from './access.js';
import { createTestUser, signIn, type TestUser } from './identity.js';
import type { workClient } from './work.js';
import { nextEmployeeId } from './employee-ids.js';

/** Synthetic fixtures for the Batch 2.5 account-link suites (real API, synthetic data only). */
export function linkClient(app: INestApplication, w: ReturnType<typeof workClient>) {
  const prisma = app.get(PrismaService);

  /** A custom ORGANIZATION role with these permissions, added to an existing user. */
  async function addPermissions(userId: string, permissions: readonly string[]): Promise<string> {
    const role = await prisma.role.create({
      data: {
        name: `Fixture extra ${Math.random().toString(36).slice(2, 10)}`,
        kind: 'CUSTOM',
        grantableScopes: ['ORGANIZATION'],
        permissions: { create: permissions.map((permissionKey) => ({ permissionKey })) },
      },
      select: { id: true },
    });
    return grantRole(app, userId, { id: role.id }, 'ORGANIZATION');
  }

  /**
   * An inert, identity-dependent grant (ASSIGNED_PEOPLE has no resolver until Batch 2.8): a
   * custom role grantable at ASSIGNED_PEOPLE, anchored to the grantee's linked Person. SQL
   * fixture only (the grant API does not accept this scope yet).
   */
  async function assignedPeopleGrant(userId: string, personId: string): Promise<string> {
    const role = await prisma.role.create({
      data: {
        name: `Fixture supervisor ${Math.random().toString(36).slice(2, 10)}`,
        kind: 'CUSTOM',
        grantableScopes: ['ASSIGNED_PEOPLE'],
        permissions: { create: [{ permissionKey: 'workforce.read' }] },
      },
      select: { id: true },
    });
    return grantRole(app, userId, { id: role.id }, 'ASSIGNED_PEOPLE', { scopeId: personId });
  }

  /** A signed-in Employee (built-in EMPLOYEE role at SELF), unlinked. */
  async function employee(email?: string): Promise<Actor> {
    const user = await createTestUser(app, {
      displayName: 'Synthetic Employee',
      ...(email ? { email } : {}),
    });
    await grantRole(app, user.id, 'EMPLOYEE');
    return { user, session: await signIn(app, user) };
  }

  /**
   * Decision B13-8: linking ends every session of the account. The holder signs in again with
   * their (trusted) password; this returns the new session.
   */
  async function signInAgain(actor: Actor): Promise<Actor> {
    return { user: actor.user, session: await signIn(app, actor.user) };
  }

  /** An account that is never signed in (for state tests). */
  function account(
    options: { status?: 'INVITED' | 'ACTIVE' | 'DEACTIVATED'; email?: string } = {},
  ): Promise<TestUser> {
    return createTestUser(app, {
      displayName: 'Synthetic Account',
      ...(options.email ? { email: options.email } : {}),
      ...(options.status ? { status: options.status } : {}),
      ...(options.status === 'INVITED' ? { withCredential: false } : {}),
    });
  }

  const versions = async (userId: string, personId: string) => ({
    user: (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).version,
    person: (await prisma.person.findUniqueOrThrow({ where: { id: personId } })).version,
  });

  /** Link through the API with the current versions. */
  async function link(
    actor: Actor,
    userId: string,
    personId: string,
    reason = 'Identity confirmed in person (synthetic)',
  ): Promise<LinkAccountResponse> {
    const v = await versions(userId, personId);
    const res = w.ok(
      await w.call(actor, 'post', `/people/${personId}/account-link`, {
        userId,
        personVersion: v.person,
        userVersion: v.user,
        reason,
      }),
      200,
    );
    return linkAccountResponseSchema.parse(res.body);
  }

  async function unlinkCall(actor: Actor, personId: string, userId: string, reason = 'Unlink') {
    const v = await versions(userId, personId);
    return w.call(actor, 'post', `/people/${personId}/account-link/remove`, {
      personVersion: v.person,
      userVersion: v.user,
      reason,
    });
  }

  /** A Person with an active WORK email (lower-cased by the API). */
  async function personWithEmail(
    owner: Actor,
    email: string,
    ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' | 'UNKNOWN' = 'KNOWN_ADULT',
  ): Promise<string> {
    const res = w.ok(
      await w.call(owner, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Amina',
        legalFamilyName: `Link${w.letters()}`,
        ageCategory,
        workEmail: email,
      }),
      201,
    );
    return (res.body as { id: string }).id;
  }

  const detail = async (actor: Actor, personId: string) =>
    personDetailSchema.parse(w.ok(await w.call(actor, 'get', `/people/${personId}`), 200).body);

  return {
    prisma,
    addPermissions,
    assignedPeopleGrant,
    employee,
    signInAgain,
    account,
    versions,
    link,
    unlinkCall,
    personWithEmail,
    detail,
  };
}

export const uniqueEmail = (label: string) =>
  `${label}.${Math.random().toString(36).slice(2, 10)}@example.test`;
