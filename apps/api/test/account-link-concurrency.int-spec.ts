import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { lockAccessControl } from '../src/access/delegation.js';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient, uniqueEmail } from './support/link.js';
import { workClient } from './support/work.js';

/**
 * Batch 2.5 interleavings. Link and unlink take the access-control lock EXCLUSIVELY, then the
 * account row, then the Person row; own-record reads take it SHARED and re-read the link.
 * Independent connections; only valid committed states are observable.
 */
describe('account linking concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let w: ReturnType<typeof workClient>;
  let l: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let admin2: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
    w = workClient(app);
    l = linkClient(app, w);
    owner = await actorWith(app, ['OWNER']);
    // Linking needs organization-wide workforce.read_protected (B13-1): HR-Officer-like admins.
    admin = await actorWith(app, ['ADMIN']);
    admin2 = await actorWith(app, ['ADMIN']);
    for (const a of [admin, admin2]) {
      const role = await app.get(PrismaService).role.create({
        data: {
          name: `Fixture HR ${Math.random().toString(36).slice(2, 10)}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'workforce.read_protected' }] },
        },
        select: { id: true },
      });
      await grantRole(app, a.user.id, { id: role.id }, 'ORGANIZATION');
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  function holdTransaction(
    work: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<void>,
  ) {
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await work(tx);
        ready();
        await gate;
      },
      { timeout: 20_000 },
    );
    return { started, release, done };
  }

  const linkBody = async (userId: string, personId: string) => {
    const v = await l.versions(userId, personId);
    return { userId, personVersion: v.person, userVersion: v.user, reason: 'Race (synthetic)' };
  };
  const post = (actor: Actor, personId: string, body: object) =>
    w.call(actor, 'post', `/people/${personId}/account-link`, body);
  const links = (where: { userId?: string; personId?: string }) =>
    prisma.user.count({
      where: {
        ...(where.userId ? { id: where.userId } : {}),
        personId: where.personId ?? { not: null },
      },
    });

  it('1. two administrators link one account to different Persons: exactly one wins', async () => {
    const acct = await l.account();
    const p1 = await l.personWithEmail(owner, uniqueEmail('r1a'));
    const p2 = await l.personWithEmail(owner, uniqueEmail('r1b'));
    const results = await Promise.all([
      post(admin, p1, await linkBody(acct.id, p1)),
      post(admin2, p2, await linkBody(acct.id, p2)),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    expect(await links({ userId: acct.id })).toBe(1);
  });

  it('2. two administrators link different accounts to one Person: exactly one wins', async () => {
    const a1 = await l.account();
    const a2 = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r2'));
    const results = await Promise.all([
      post(admin, p, await linkBody(a1.id, p)),
      post(admin2, p, await linkBody(a2.id, p)),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    expect(await prisma.user.count({ where: { personId: p } })).toBe(1);
  });

  it('3. the same link requested twice: one 200, one 409, one link', async () => {
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r3'));
    const body = await linkBody(acct.id, p);
    const results = await Promise.all([post(admin, p, body), post(admin2, p, body)]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    const v = await l.versions(acct.id, p);
    expect(v).toEqual({ user: body.userVersion + 1, person: body.personVersion + 1 });
  });

  it('4. an account deactivation in progress makes a link wait and then fail', async () => {
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r4'));
    const body = await linkBody(acct.id, p);
    const deactivation = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'exclusive');
      await tx.$executeRaw`UPDATE users SET status = 'DEACTIVATED', version = version + 1 WHERE id = ${acct.id}::uuid`;
    });
    await deactivation.started;
    const pending = post(admin, p, body).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    deactivation.release();
    await deactivation.done;
    expect(codeOf(await pending)).toBe('CONFLICT');
    expect(await links({ userId: acct.id })).toBe(0);
    // And the real endpoints, concurrently: always a consistent outcome.
    const acct2 = await l.account();
    const p2 = await l.personWithEmail(owner, uniqueEmail('r4b'));
    const [linkRes, deactRes] = await Promise.all([
      post(admin, p2, await linkBody(acct2.id, p2)),
      w.call(admin2, 'post', `/users/${acct2.id}/deactivate`, { reason: 'Race (synthetic)' }),
    ]);
    expect(codeOf(deactRes)).toBe('200');
    expect(['200', 'CONFLICT']).toContain(codeOf(linkRes));
    const final = await prisma.user.findUniqueOrThrow({ where: { id: acct2.id } });
    expect(final.status).toBe('DEACTIVATED');
    expect(final.personId === p2).toBe(codeOf(linkRes) === '200');
  });

  it('5. a Person deactivation in progress makes a link wait and then fail', async () => {
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r5'));
    const body = await linkBody(acct.id, p);
    const deactivation = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'shared');
      await tx.$queryRaw`SELECT id FROM persons WHERE id = ${p}::uuid FOR UPDATE`;
      await tx.$executeRaw`UPDATE persons SET status = 'INACTIVE', version = version + 1 WHERE id = ${p}::uuid`;
    });
    await deactivation.started;
    const pending = post(admin, p, body).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    deactivation.release();
    await deactivation.done;
    expect(codeOf(await pending)).toBe('CONFLICT');
    expect(await links({ personId: p })).toBe(0);
  });

  it('6. a role change in progress is seen: the link is re-checked against the new roles', async () => {
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r6'));
    const body = await linkBody(acct.id, p);
    const ownerRole = await prisma.role.findUniqueOrThrow({ where: { key: 'OWNER' } });
    const promotion = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'exclusive');
      await tx.userRoleGrant.create({
        data: {
          userId: acct.id,
          roleId: ownerRole.id,
          scopeType: 'ORGANIZATION',
          validFrom: new Date(Date.UTC(2026, 0, 1)),
          grantedAt: new Date(Date.UTC(2026, 0, 1)),
        },
      });
    });
    await promotion.started;
    const pending = post(admin, p, body).then((r) => r);
    expect(await settlesWithin(pending, 400)).toBe(false);
    promotion.release();
    await promotion.done;
    // The account now holds OWNER: an Admin no longer controls it.
    expect(codeOf(await pending)).toBe('FORBIDDEN');
    expect(await links({ userId: acct.id })).toBe(0);
  });

  it("7. the administrator's grants revoked after authorization: nothing is linked", async () => {
    const revoked = await actorWith(app, ['ADMIN']);
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r7'));
    const grant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: revoked.user.id, revokedAt: null },
    });
    const original = authz.loadGrants.bind(authz);
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader && userId === revoked.user.id) {
        await prisma.userRoleGrant.updateMany({
          where: { id: grant.id, revokedAt: null },
          data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
        });
      }
      return original(userId, reader);
    });
    expect(codeOf(await post(revoked, p, await linkBody(acct.id, p)))).toBe('FORBIDDEN');
    expect(await links({ userId: acct.id })).toBe(0);
  });

  it('8. an unlink waits for an in-flight SELF read; the next read sees no Person', async () => {
    let employee = await l.employee();
    const p = await l.personWithEmail(owner, uniqueEmail('r8'));
    await l.link(admin, employee.user.id, p);
    employee = await l.signInAgain(employee); // B13-8: the link ended the session
    // An own-record read in progress holds the access lock SHARED.
    const read = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'shared');
      await tx.$queryRaw`SELECT person_id FROM users WHERE id = ${employee.user.id}::uuid`;
    });
    await read.started;
    const unlink = l.unlinkCall(admin, p, employee.user.id).then((r) => r);
    expect(await settlesWithin(unlink, 400)).toBe(false);
    read.release();
    await read.done;
    expect(codeOf(await unlink)).toBe('200');
    w.problem(await w.call(employee, 'get', '/me/person'), 404, 'NOT_FOUND');

    // The other order: an unlink in progress (EXCLUSIVE) makes a read wait; it sees the result.
    await l.link(admin, employee.user.id, p);
    employee = await l.signInAgain(employee);
    const unlinking = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'exclusive');
      await tx.$executeRaw`UPDATE users SET person_id = NULL, version = version + 1 WHERE id = ${employee.user.id}::uuid`;
    });
    await unlinking.started;
    const pendingRead = w.call(employee, 'get', '/me/person').then((r) => r);
    expect(await settlesWithin(pendingRead, 400)).toBe(false);
    unlinking.release();
    await unlinking.done;
    expect(codeOf(await pendingRead)).toBe('NOT_FOUND');
  });

  it('9. an unlink racing an account change at the same version: exactly one wins', async () => {
    const acct = await l.account();
    const p = await l.personWithEmail(owner, uniqueEmail('r9'));
    await l.link(admin, acct.id, p);
    const v = await l.versions(acct.id, p);
    const results = await Promise.all([
      w.call(admin, 'post', `/people/${p}/account-link/remove`, {
        personVersion: v.person,
        userVersion: v.user,
        reason: 'Race (synthetic)',
      }),
      w.call(admin2, 'patch', `/users/${acct.id}`, {
        version: v.user,
        displayName: 'Synthetic Renamed',
      }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: acct.id } })).version).toBe(
      v.user + 1,
    );
  });

  it('10. unlink with identity-dependent grants: all revoked atomically, including one granted meanwhile', async () => {
    const acct = await createTestUser(app, { displayName: 'Synthetic Supervisor' });
    await grantRole(app, acct.id, 'EMPLOYEE');
    const p = await l.personWithEmail(owner, uniqueEmail('r10'));
    await l.link(admin, acct.id, p);
    const first = await l.assignedPeopleGrant(acct.id, p);
    // A grant being created (exclusive lock held) while the unlink is requested.
    const role = await prisma.role.create({
      data: {
        name: `Fixture race ${Math.random().toString(36).slice(2, 8)}`,
        kind: 'CUSTOM',
        grantableScopes: ['ASSIGNED_PEOPLE'],
        permissions: { create: [{ permissionKey: 'workforce.read' }] },
      },
    });
    let second = '';
    const granting = holdTransaction(async (tx) => {
      await lockAccessControl(tx, 'exclusive');
      second = (
        await tx.userRoleGrant.create({
          data: {
            userId: acct.id,
            roleId: role.id,
            scopeType: 'ASSIGNED_PEOPLE',
            scopeId: p,
            validFrom: new Date(Date.UTC(2026, 0, 1)),
            grantedAt: new Date(Date.UTC(2026, 0, 1)),
          },
        })
      ).id;
    });
    await granting.started;
    const v = await l.versions(acct.id, p);
    const body = { personVersion: v.person, userVersion: v.user, reason: 'Race (synthetic)' };
    const unlinks = Promise.all([
      w.call(admin, 'post', `/people/${p}/account-link/remove`, body),
      w.call(admin2, 'post', `/people/${p}/account-link/remove`, body),
    ]);
    expect(await settlesWithin(unlinks, 400)).toBe(false);
    granting.release();
    await granting.done;
    const results = await unlinks;
    expect(results.map(codeOf).sort()).toEqual(['200', 'CONFLICT']);
    const winner = results.find((r) => r.status === 200);
    expect((winner?.body as { revokedGrantCount: number }).revokedGrantCount).toBe(2);
    for (const id of [first, second]) {
      expect(await prisma.userRoleGrant.findUniqueOrThrow({ where: { id } })).toMatchObject({
        revocationReason: 'ACCOUNT_UNLINKED',
      });
    }
    expect(
      await prisma.userRoleGrant.count({
        where: { userId: acct.id, scopeType: 'ASSIGNED_PEOPLE', revokedAt: null },
      }),
    ).toBe(0);
    // The unrelated EMPLOYEE grant remains.
    expect(
      await prisma.userRoleGrant.count({
        where: { userId: acct.id, scopeType: 'SELF', revokedAt: null },
      }),
    ).toBe(1);
    expect(await links({ userId: acct.id })).toBe(0);
    // The account can still sign in.
    await signIn(app, acct);
  });
});
