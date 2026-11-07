import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  effectiveAccessResponseSchema,
  grantListResponseSchema,
  problemDetailsSchema,
  SYSTEM_ROLES,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import type { AuthContext } from '../src/auth/auth-context.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';

describe('permission enforcement (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const clock = new ManualClock();

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const get = (actor: Actor, path: string) =>
    request(httpServer(app)).get(`/api/v1${path}`).set('cookie', actor.session.cookie);

  async function effective(actor: Actor) {
    const res = await get(actor, '/access/me').expect(200);
    return effectiveAccessResponseSchema.parse(res.body);
  }

  function expectForbidden(res: request.Response) {
    expect(res.status).toBe(403);
    const problem = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(problem.code).toBe('FORBIDDEN');
    expect(problem.detail).toBe('You do not have permission to perform this action.');
  }

  describe('default roles', () => {
    it.each(Object.values(SYSTEM_ROLES))(
      '$key holds exactly its documented permissions at its scope',
      async (role) => {
        const actor = await actorWith(app, [role.key]);
        const access = await effective(actor);
        const scope = role.grantableScopes[0];
        expect(access.roles).toEqual([
          expect.objectContaining({ key: role.key, scopeType: scope, scopeId: null }),
        ]);
        expect(access.permissions).toEqual(
          [...role.permissions].sort().map((key) => ({ key, scopes: [scope] })),
        );
      },
    );

    it('keeps audit-log access separate from administration', async () => {
      const admin = await effective(await actorWith(app, ['ADMIN']));
      const owner = await effective(await actorWith(app, ['OWNER']));
      expect(admin.permissions.map((p) => p.key)).not.toContain('audit.read');
      expect(owner.permissions.map((p) => p.key)).toContain('audit.read');
    });

    it('never gives Payroll Staff approval permissions', async () => {
      const payroll = await effective(await actorWith(app, ['PAYROLL_STAFF']));
      const keys = payroll.permissions.map((p) => p.key);
      expect(keys).toEqual(
        expect.arrayContaining(['compensation.read', 'compensation.propose', 'payroll.prepare']),
      );
      expect(keys).not.toContain('compensation.approve');
      expect(keys).not.toContain('payroll.approve');
    });

    it('combines multiple roles, keeping each permission’s scope', async () => {
      const access = await effective(await actorWith(app, ['EMPLOYEE', 'PAYROLL_STAFF']));
      expect(access.roles.map((r) => r.key).sort()).toEqual(['EMPLOYEE', 'PAYROLL_STAFF']);
      expect(access.permissions).toEqual(
        expect.arrayContaining([
          { key: 'workforce.read', scopes: ['ORGANIZATION', 'SELF'] },
          { key: 'leave.request', scopes: ['SELF'] },
          { key: 'payroll.prepare', scopes: ['ORGANIZATION'] },
        ]),
      );
    });
  });

  describe('deny by default', () => {
    it('gives a signed-in user without roles nothing beyond self-service', async () => {
      const nobody = await actorWith(app, []);
      expect(await effective(nobody)).toEqual({ roles: [], permissions: [] });
      for (const path of [
        '/access/roles',
        '/access/permissions',
        `/access/roles/${randomUUID()}`,
      ]) {
        expectForbidden(await get(nobody, path));
      }
      await get(nobody, '/auth/me').expect(200); // authentication itself still works
    });

    it('audits denied privileged operations, throttled per actor and route', async () => {
      const nobody = await actorWith(app, []);
      for (let i = 0; i < 3; i++) expectForbidden(await get(nobody, '/access/roles'));
      const events = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: nobody.user.id },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        outcome: 'DENIED',
        details: { required: ['roles.read'], where: 'GET /api/v1/access/roles' },
      });
    });

    it('requires ALL listed permissions: an Administrator cannot define roles', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      await get(admin, '/access/roles').expect(200);
      const res = await request(httpServer(app))
        .post('/api/v1/access/roles')
        .set('cookie', admin.session.cookie)
        .set('x-csrf-token', admin.session.csrfToken)
        .send({
          name: 'Should Fail',
          permissionKeys: ['roles.read'],
          grantableScopes: ['ORGANIZATION'],
        });
      expectForbidden(res);
    });
  });

  describe('scopes', () => {
    it('SELF: an employee may read their own grants but not anyone else’s', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const other = await createTestUser(app);
      const own = await get(employee, `/access/users/${employee.user.id}/grants`).expect(200);
      expect(grantListResponseSchema.parse(own.body).grants).toHaveLength(1);
      expectForbidden(await get(employee, `/access/users/${other.id}/grants`));
    });

    it('ORGANIZATION: an administrator may read anyone’s grants', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const employee = await actorWith(app, ['EMPLOYEE']);
      await get(admin, `/access/users/${employee.user.id}/grants`).expect(200);
    });

    it('a SELF grant never authorises organisation-level operations', async () => {
      // EMPLOYEE's permissions are SELF-scoped, so organisation routes stay closed even
      // though the role "has" grants.read.
      const employee = await actorWith(app, ['EMPLOYEE']);
      expectForbidden(await get(employee, '/access/roles'));
    });

    it('unsupported scopes fail closed: a DEPARTMENT grant is never organisation-wide', async () => {
      const user = await createTestUser(app);
      const role = await prisma.role.create({
        data: {
          name: `Department Reporter ${randomUUID()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION', 'DEPARTMENT'],
          permissions: { create: [{ permissionKey: 'reports.read' }] },
        },
      });
      // Batch 2.8: the database now refuses DEPARTMENT grants outright (inert scope, P35)...
      await expect(
        grantRole(app, user.id, { id: role.id }, 'DEPARTMENT', { scopeId: randomUUID() }),
      ).rejects.toThrow(/DEPARTMENT scope cannot be granted/);
      // ...and a DEPARTMENT grant that somehow existed would still confer nothing: there is no
      // resolver for it (fails closed), evaluated here on an in-memory grant.
      const session = await signIn(app, user);
      const authz = app.get(AuthorizationService);
      const auth = {
        user: { id: user.id, email: user.email, displayName: 'x' },
        session: session.body.session,
        token: 'not-used',
      } as unknown as AuthContext;
      const department = [
        {
          grantId: randomUUID(),
          roleId: role.id,
          roleKey: null,
          roleName: role.name,
          scopeType: 'DEPARTMENT' as const,
          scopeId: randomUUID(),
          permissions: new Set(['reports.read']),
        },
      ];
      expect(
        await authz.grantsCover(department, auth, 'reports.read', { type: 'organization' }),
      ).toBe(false);
      expect(
        await authz.grantsCover(department, auth, 'reports.read', {
          type: 'department',
          departmentId: randomUUID(),
        }),
      ).toBe(false);
      expect(await authz.holdsAnywhere(auth, 'reports.read')).toBe(false);
    });
  });

  describe('changes apply to the next request (no sign-out needed)', () => {
    it('revoking a role removes access immediately', async () => {
      const user = await createTestUser(app);
      const grantId = await grantRole(app, user.id, 'ADMIN');
      const actor = { user, session: await signIn(app, user) };
      await get(actor, '/access/roles').expect(200);

      await prisma.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: clock.now(), revocationReason: 'REVOKED' },
      });
      expectForbidden(await get(actor, '/access/roles'));
    });

    it('a deactivated custom role confers nothing until reactivated', async () => {
      const user = await createTestUser(app);
      const role = await prisma.role.create({
        data: {
          name: `Role Viewer ${randomUUID()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'roles.read' }] },
        },
      });
      await grantRole(app, user.id, { id: role.id });
      const actor = { user, session: await signIn(app, user) };
      await get(actor, '/access/roles').expect(200);

      await prisma.role.update({ where: { id: role.id }, data: { isActive: false } });
      expectForbidden(await get(actor, '/access/roles'));
      await prisma.role.update({ where: { id: role.id }, data: { isActive: true } });
      await get(actor, '/access/roles').expect(200);
    });

    it('a temporary grant stops working when it expires', async () => {
      const user = await createTestUser(app);
      await grantRole(app, user.id, 'ADMIN', 'ORGANIZATION', {
        validUntil: new Date(clock.nowMs() + 10 * 60_000),
      });
      const actor = { user, session: await signIn(app, user) };
      await get(actor, '/access/roles').expect(200);
      clock.advance(10 * 60_000);
      // Re-sign in (the session idles out over the same period in real use).
      const fresh = { user, session: await signIn(app, user) };
      expectForbidden(await get(fresh, '/access/roles'));
    });

    it('a deactivated account loses every permission (authentication fails first)', async () => {
      const actor = await actorWith(app, ['ADMIN']);
      await prisma.user.update({ where: { id: actor.user.id }, data: { status: 'DEACTIVATED' } });
      expect((await get(actor, '/access/roles')).status).toBe(401);
    });
  });
});
