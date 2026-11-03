import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { grantSchema, problemDetailsSchema, type Role, roleSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, roleId } from './support/access.js';
import { createTestUser } from './support/identity.js';

describe('role and grant administration (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const send = (actor: Actor, method: 'post' | 'patch', path: string, body: object) => {
    const agent = request(httpServer(app));
    const req = method === 'post' ? agent.post(`/api/v1${path}`) : agent.patch(`/api/v1${path}`);
    return req
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken)
      .send(body);
  };

  function problem(res: request.Response, status: number, code: string) {
    expect(res.status).toBe(status);
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  }

  const uniqueName = (base: string) => `${base} ${randomUUID().slice(0, 8)}`;

  async function createRole(owner: Actor, body: Partial<Record<string, unknown>> = {}) {
    const res = await send(owner, 'post', '/access/roles', {
      name: uniqueName('Custom Role'),
      description: 'Synthetic test role',
      permissionKeys: ['roles.read'],
      grantableScopes: ['ORGANIZATION'],
      ...body,
    });
    expect(res.status).toBe(201);
    return roleSchema.parse(res.body);
  }

  async function auditFor(action: string, actorUserId: string) {
    return prisma.auditEvent.findMany({
      where: { action, actorUserId },
      orderBy: { occurredAt: 'asc' },
    });
  }

  describe('custom role definitions (Owner only)', () => {
    it('lets an Owner create a custom role, audited', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const role = await createRole(owner, {
        permissionKeys: ['roles.read', 'grants.read', 'audit.read'],
        grantableScopes: ['ORGANIZATION', 'SELF'],
      });
      expect(role).toMatchObject({
        kind: 'CUSTOM',
        key: null,
        isActive: true,
        version: 1,
        permissions: ['audit.read', 'grants.read', 'roles.read'],
      });
      const [event] = await auditFor('access.role.created', owner.user.id);
      expect(event).toMatchObject({
        subjectType: 'role',
        subjectId: role.id,
        details: { permissionKeys: ['audit.read', 'grants.read', 'roles.read'] },
      });
    });

    it('refuses non-delegable permissions in custom roles (privilege escalation)', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const res = await send(owner, 'post', '/access/roles', {
        name: uniqueName('Shadow Owner'),
        permissionKeys: ['roles.manage'],
        grantableScopes: ['ORGANIZATION'],
      });
      problem(res, 403, 'FORBIDDEN');
      const [event] = await auditFor('access.escalation_blocked', owner.user.id);
      expect(event).toMatchObject({
        outcome: 'DENIED',
        details: { reason: 'role_definition', nonDelegable: ['roles.manage'] },
      });
    });

    it('refuses permissions that would be inert at the role’s scopes', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const res = await send(owner, 'post', '/access/roles', {
        name: uniqueName('Inert'),
        permissionKeys: ['roles.read'],
        grantableScopes: ['SELF'],
      });
      expect(problem(res, 400, 'VALIDATION_FAILED').errors?.[0]?.path).toBe('permissionKeys');
    });

    it('refuses unsupported scopes and unknown permissions at validation', async () => {
      const owner = await actorWith(app, ['OWNER']);
      for (const body of [
        {
          name: uniqueName('Dept'),
          permissionKeys: ['reports.read'],
          grantableScopes: ['DEPARTMENT'],
        },
        {
          name: uniqueName('Made Up'),
          permissionKeys: ['payroll.steal'],
          grantableScopes: ['ORGANIZATION'],
        },
      ]) {
        problem(await send(owner, 'post', '/access/roles', body), 400, 'VALIDATION_FAILED');
      }
    });

    it('rejects duplicate role names, including a built-in name in another case', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const role = await createRole(owner);
      for (const name of [role.name, 'administrator']) {
        const res = await send(owner, 'post', '/access/roles', {
          name,
          permissionKeys: ['roles.read'],
          grantableScopes: ['ORGANIZATION'],
        });
        problem(res, 409, 'CONFLICT');
      }
    });

    it('updates with optimistic concurrency and audits the permission diff', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const role = await createRole(owner, { permissionKeys: ['roles.read', 'grants.read'] });
      const updated = roleSchema.parse(
        (
          await send(owner, 'patch', `/access/roles/${role.id}`, {
            version: 1,
            permissionKeys: ['roles.read', 'audit.read'],
          }).expect(200)
        ).body,
      );
      expect(updated).toMatchObject({ version: 2, permissions: ['audit.read', 'roles.read'] });
      const [event] = await auditFor('access.role.updated', owner.user.id);
      expect(event?.details).toMatchObject({
        addedPermissions: ['audit.read'],
        removedPermissions: ['grants.read'],
        version: 2,
      });

      // A stale version is rejected.
      problem(
        await send(owner, 'patch', `/access/roles/${role.id}`, {
          version: 1,
          name: uniqueName('Late'),
        }),
        409,
        'CONFLICT',
      );
    });

    it('never modifies, deactivates or activates built-in roles', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const adminRole = await roleId(app, 'ADMIN');
      problem(
        await send(owner, 'patch', `/access/roles/${adminRole}`, {
          version: 1,
          permissionKeys: ['audit.read'],
        }),
        403,
        'FORBIDDEN',
      );
      problem(
        await send(owner, 'post', `/access/roles/${adminRole}/deactivate`, { reason: 'test' }),
        403,
        'FORBIDDEN',
      );
      const events = await auditFor('access.escalation_blocked', owner.user.id);
      expect(
        events.every((e) => (e.details as { reason: string }).reason === 'built_in_role'),
      ).toBe(true);
      expect(events).toHaveLength(2);
    });

    it('deactivates and reactivates a custom role with a reason, audited', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const role = await createRole(owner);
      const off = roleSchema.parse(
        (
          await send(owner, 'post', `/access/roles/${role.id}/deactivate`, {
            reason: 'Retired role',
          }).expect(200)
        ).body,
      );
      expect(off).toMatchObject({ isActive: false, version: 2 });
      problem(
        await send(owner, 'post', `/access/roles/${role.id}/deactivate`, { reason: 'again' }),
        409,
        'CONFLICT',
      );
      await send(owner, 'post', `/access/roles/${role.id}/activate`, {
        reason: 'Needed again',
      }).expect(200);
      const [event] = await auditFor('access.role.deactivated', owner.user.id);
      expect(event).toMatchObject({ reason: 'Retired role', subjectId: role.id });
    });

    it('rolls the role back if its audit record cannot be written', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const audit = app.get(AuditService);
      const original = audit.record.bind(audit);
      vi.spyOn(audit, 'record').mockImplementation(async (input, tx) => {
        if (input.action === 'access.role.created') throw new Error('simulated audit failure');
        return original(input, tx);
      });
      const name = uniqueName('Never Created');
      const res = await send(owner, 'post', '/access/roles', {
        name,
        permissionKeys: ['roles.read'],
        grantableScopes: ['ORGANIZATION'],
      });
      expect(res.status).toBe(500);
      expect(await prisma.role.findUnique({ where: { name } })).toBeNull();
    });
  });

  describe('granting and revoking roles', () => {
    const grant = (actor: Actor, userId: string, roleIdValue: string, scopeType = 'ORGANIZATION') =>
      send(actor, 'post', '/access/grants', {
        userId,
        roleId: roleIdValue,
        scopeType,
        reason: 'Test grant',
      });

    it('lets an Owner grant ADMIN, audited, and returns the grant', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const target = await createTestUser(app);
      const res = await grant(owner, target.id, await roleId(app, 'ADMIN')).expect(201);
      const created = grantSchema.parse(res.body);
      expect(created).toMatchObject({
        userId: target.id,
        roleKey: 'ADMIN',
        scopeType: 'ORGANIZATION',
        grantedById: owner.user.id,
      });
      const [event] = await auditFor('access.grant.created', owner.user.id);
      expect(event).toMatchObject({
        subjectId: target.id,
        reason: 'Test grant',
        details: { roleKey: 'ADMIN' },
      });
    });

    it('lets an Administrator grant EMPLOYEE at SELF scope', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const target = await createTestUser(app);
      await grant(admin, target.id, await roleId(app, 'EMPLOYEE'), 'SELF').expect(201);
    });

    it.each([
      [
        'PAYROLL_STAFF (needs compensation and payroll permissions)',
        'PAYROLL_STAFF',
        'exceeds_actor_permissions',
      ],
      ['OWNER', 'OWNER', 'owner_role_requires_owner'],
    ] as const)('stops an Administrator granting %s', async (_label, key, reason) => {
      const admin = await actorWith(app, ['ADMIN']);
      const target = await createTestUser(app);
      problem(await grant(admin, target.id, await roleId(app, key)), 403, 'FORBIDDEN');
      const [event] = await auditFor('access.escalation_blocked', admin.user.id);
      expect(event).toMatchObject({ outcome: 'DENIED', subjectId: target.id, details: { reason } });
    });

    it('stops an Administrator granting a custom role with permissions they lack (audit.read)', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const auditViewer = await createRole(owner, { permissionKeys: ['audit.read'] });
      const admin = await actorWith(app, ['ADMIN', 'EMPLOYEE']); // a role combination still lacks it
      const target = await createTestUser(app);
      problem(await grant(admin, target.id, auditViewer.id), 403, 'FORBIDDEN');
      const [event] = await auditFor('access.escalation_blocked', admin.user.id);
      expect(event?.details).toMatchObject({ missingPermissions: ['audit.read'] });
    });

    it('delegates SELF-only permissions freely but dual-scope ones only if held organisation-wide', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const selfLeave = await createRole(owner, {
        permissionKeys: ['leave.request'],
        grantableScopes: ['SELF'],
      });
      const selfPay = await createRole(owner, {
        permissionKeys: ['compensation.read'],
        grantableScopes: ['SELF'],
      });
      const target = await createTestUser(app);
      await grant(admin, target.id, selfLeave.id, 'SELF').expect(201);
      problem(await grant(admin, target.id, selfPay.id, 'SELF'), 403, 'FORBIDDEN');
    });

    it('never lets anyone grant or revoke their own roles', async () => {
      const owner = await actorWith(app, ['OWNER']);
      problem(
        await grant(owner, owner.user.id, await roleId(app, 'PAYROLL_STAFF')),
        403,
        'FORBIDDEN',
      );
      const ownGrant = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: owner.user.id },
      });
      problem(
        await send(owner, 'post', `/access/grants/${ownGrant.id}/revoke`, { reason: 'self' }),
        403,
        'FORBIDDEN',
      );
      const events = await auditFor('access.escalation_blocked', owner.user.id);
      expect(events.map((e) => (e.details as { reason: string }).reason)).toEqual([
        'own_grant',
        'own_grant',
      ]);
    });

    it('requires roles.assign: other roles cannot grant at all', async () => {
      const payroll = await actorWith(app, ['PAYROLL_STAFF']);
      const target = await createTestUser(app);
      problem(
        await grant(payroll, target.id, await roleId(app, 'EMPLOYEE'), 'SELF'),
        403,
        'FORBIDDEN',
      );
    });

    it('validates scope, duplicates, unknown roles and deactivated accounts', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const target = await createTestUser(app);
      problem(
        await grant(owner, target.id, await roleId(app, 'EMPLOYEE'), 'ORGANIZATION'),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await grant(owner, target.id, await roleId(app, 'ADMIN'), 'DEPARTMENT'),
        400,
        'VALIDATION_FAILED',
      );
      await grant(owner, target.id, await roleId(app, 'ADMIN')).expect(201);
      problem(await grant(owner, target.id, await roleId(app, 'ADMIN')), 409, 'CONFLICT');
      problem(await grant(owner, target.id, randomUUID()), 404, 'NOT_FOUND');
      const gone = await createTestUser(app, { status: 'DEACTIVATED' });
      problem(await grant(owner, gone.id, await roleId(app, 'ADMIN')), 409, 'CONFLICT');
    });

    it('refuses temporary Owner grants and past expiry dates', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const target = await createTestUser(app);
      const future = new Date(Date.now() + 86_400_000).toISOString();
      problem(
        await send(owner, 'post', '/access/grants', {
          userId: target.id,
          roleId: await roleId(app, 'OWNER'),
          scopeType: 'ORGANIZATION',
          validUntil: future,
        }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await send(owner, 'post', '/access/grants', {
          userId: target.id,
          roleId: await roleId(app, 'ADMIN'),
          scopeType: 'ORGANIZATION',
          validUntil: '2020-01-01T00:00:00Z',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('revokes symmetrically: an Administrator cannot strip a role they could not grant', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const payroll = await createTestUser(app);
      const created = grantSchema.parse(
        (await grant(owner, payroll.id, await roleId(app, 'PAYROLL_STAFF')).expect(201)).body,
      );
      problem(
        await send(admin, 'post', `/access/grants/${created.id}/revoke`, { reason: 'x' }),
        403,
        'FORBIDDEN',
      );
      const revoked = grantSchema.parse(
        (
          await send(owner, 'post', `/access/grants/${created.id}/revoke`, {
            reason: 'Left payroll',
          }).expect(200)
        ).body,
      );
      expect(revoked.revokedById).toBe(owner.user.id);
      problem(
        await send(owner, 'post', `/access/grants/${created.id}/revoke`, { reason: 'again' }),
        404,
        'NOT_FOUND',
      );
    });

    it('lets one Owner remove another while an active Owner remains', async () => {
      const first = await actorWith(app, ['OWNER']);
      const second = await actorWith(app, ['OWNER']);
      const secondGrant = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: second.user.id },
      });
      await send(first, 'post', `/access/grants/${secondGrant.id}/revoke`, {
        reason: 'Handover',
      }).expect(200);
      // The removed Owner loses access on the next request.
      problem(
        await request(httpServer(app))
          .get('/api/v1/access/roles')
          .set('cookie', second.session.cookie),
        403,
        'FORBIDDEN',
      );
    });
  });

  it('returns role bodies that match the contract', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const res = await request(httpServer(app))
      .get('/api/v1/access/roles')
      .set('cookie', owner.session.cookie)
      .expect(200);
    const roles = (res.body as { roles: Role[] }).roles.map((r) => roleSchema.parse(r));
    expect(
      roles
        .filter((r) => r.kind === 'SYSTEM')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['ADMIN', 'EMPLOYEE', 'OWNER', 'PAYROLL_STAFF']);
  });
});
