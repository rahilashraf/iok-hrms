import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, roleId } from './support/access.js';
import { createTestUser } from './support/identity.js';

/**
 * Deterministic interleavings for access-control mutations. Each test intercepts the
 * in-transaction re-read of the actor's authority (`loadGrants` with a transaction client),
 * which runs right after the access-control lock is taken, and injects a concurrent change
 * or request exactly there.
 */
describe('access-control concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    authz = app.get(AuthorizationService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const send = (actor: Actor, path: string, body: object) =>
    request(httpServer(app))
      .post(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken)
      .send(body);

  /** Run `inside` the first time an access mutation re-reads authority in its transaction. */
  function insideLockedMutation(inside: () => Promise<void>): void {
    const original = authz.loadGrants.bind(authz);
    let fired = false;
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader && !fired) {
        fired = true;
        await inside();
      }
      return original(userId, reader);
    });
  }

  /** Whether `promise` settles within `ms` (used only to show that a request is blocked). */
  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  it('an actor whose authority is revoked after authorisation cannot complete the grant', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const target = await createTestUser(app);
    const adminGrant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: admin.user.id },
    });

    // The request passed the guard with ADMIN; the role is revoked before the grant commits.
    insideLockedMutation(async () => {
      await prisma.userRoleGrant.update({
        where: { id: adminGrant.id },
        data: { revokedAt: new Date(), revokedById: owner.user.id, revocationReason: 'REVOKED' },
      });
    });
    const res = await send(admin, '/access/grants', {
      userId: target.id,
      roleId: await roleId(app, 'EMPLOYEE'),
      scopeType: 'SELF',
    });

    expect(res.status).toBe(403);
    expect(await prisma.userRoleGrant.count({ where: { userId: target.id } })).toBe(0);
    expect(
      await prisma.auditEvent.count({
        where: { action: 'access.denied', actorUserId: admin.user.id },
      }),
    ).toBe(1);
  });

  it('two Owners revoking each other at once can never leave zero Owners', async () => {
    const a = await actorWith(app, ['OWNER']);
    const b = await actorWith(app, ['OWNER']);
    const grantOf = async (actor: Actor) =>
      (await prisma.userRoleGrant.findFirstOrThrow({ where: { userId: actor.user.id } })).id;
    const [grantA, grantB] = [await grantOf(a), await grantOf(b)];

    let bRequest: Promise<request.Response> | undefined;
    let bFinishedWhileALocked = true;
    // A holds the access-control lock; B starts its mirror-image revocation right then.
    insideLockedMutation(async () => {
      bRequest = send(b, `/access/grants/${grantA}/revoke`, { reason: 'Race' }).then((r) => r);
      bFinishedWhileALocked = await settlesWithin(bRequest, 750);
    });
    const aResponse = await send(a, `/access/grants/${grantB}/revoke`, { reason: 'Race' });
    const bResponse = await bRequest;

    expect(bFinishedWhileALocked).toBe(false); // B waited for A's transaction
    expect(aResponse.status).toBe(200);
    expect(bResponse?.status).toBe(403); // B is no longer an Owner when its turn comes
    const remaining = await prisma.userRoleGrant.findMany({
      where: { id: { in: [grantA, grantB] }, revokedAt: null },
    });
    expect(remaining.map((g) => g.id)).toEqual([grantA]);
  });

  it('concurrent identical grants create exactly one', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const target = await createTestUser(app);
    const body = {
      userId: target.id,
      roleId: await roleId(app, 'ADMIN'),
      scopeType: 'ORGANIZATION',
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => send(owner, '/access/grants', body)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(
      await prisma.userRoleGrant.count({ where: { userId: target.id, revokedAt: null } }),
    ).toBe(1);
  });

  it('concurrent edits of one role: exactly one wins, the other gets 409', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const created = await send(owner, '/access/roles', {
      name: `Concurrent ${Date.now()}`,
      permissionKeys: ['roles.read'],
      grantableScopes: ['ORGANIZATION'],
    }).expect(201);
    const id = (created.body as { id: string }).id;
    const patch = (name: string) =>
      request(httpServer(app))
        .patch(`/api/v1/access/roles/${id}`)
        .set('cookie', owner.session.cookie)
        .set('x-csrf-token', owner.session.csrfToken)
        .send({ version: 1, name });
    const results = await Promise.all([
      patch(`First ${Date.now()}`),
      patch(`Second ${Date.now()}`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await prisma.role.findUniqueOrThrow({ where: { id } })).version).toBe(2);
  });

  it('a role change committed while a request is in flight applies from the next request', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const holder = await actorWith(app, ['ADMIN']);
    const get = () =>
      request(httpServer(app)).get('/api/v1/access/roles').set('cookie', holder.session.cookie);
    await get().expect(200);
    const grant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: holder.user.id },
    });
    await send(owner, `/access/grants/${grant.id}/revoke`, { reason: 'Removed' }).expect(200);
    expect((await get()).status).toBe(403);
  });
});
