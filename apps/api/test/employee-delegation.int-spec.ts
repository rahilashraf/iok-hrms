import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  personCreatedResponseSchema,
  personListResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole, roleId } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { nextEmployeeId } from './support/employee-ids.js';
import { syntheticLetters } from './support/markers.js';

/**
 * Decision P12b and its approved implementation clarification (2026-11-04): the built-in
 * EMPLOYEE role holds `workforce.read_protected` at SELF scope, and an Admin (who must not hold
 * that permission) may still grant and invite the Employee role. The exception is exactly that
 * role at exactly SELF scope: custom roles, other scopes and other roles are delegated as before,
 * and granting confers nothing on the Admin. Synthetic data only.
 */
describe('EMPLOYEE / SELF delegation exception (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let employeeRoleId: string;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    employeeRoleId = await roleId(app, 'EMPLOYEE');
  });

  afterAll(async () => {
    await app.close();
  });

  const call = (actor: Actor, method: 'get' | 'post' | 'patch', path: string, body?: object) => {
    const client = request(httpServer(app));
    const req = client[method]
      .bind(client)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    return body === undefined ? req : req.send(body);
  };
  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);
  const email = () => `invitee.${randomUUID()}@example.test`;

  async function customRole(permissionKeys: string[], grantableScopes: string[]): Promise<string> {
    const res = await call(owner, 'post', '/access/roles', {
      name: `Synthetic custom ${randomUUID().slice(0, 8)}`,
      permissionKeys,
      grantableScopes,
    });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }

  it('the built-in roles hold workforce.read_protected exactly as approved', async () => {
    const rows = await prisma.$queryRaw<{ key: string; scopes: string[] }[]>`
      SELECT r.key, r.grantable_scopes::text[] AS scopes FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      WHERE rp.permission_key = 'workforce.read_protected' AND r.kind = 'SYSTEM' ORDER BY r.key`;
    expect(rows).toEqual([
      { key: 'EMPLOYEE', scopes: ['SELF'] },
      { key: 'OWNER', scopes: ['ORGANIZATION'] },
    ]);
  });

  it('an Admin can grant the built-in Employee role at SELF scope', async () => {
    const target = await createTestUser(app);
    const res = await call(admin, 'post', '/access/grants', {
      userId: target.id,
      roleId: employeeRoleId,
      scopeType: 'SELF',
      reason: 'New staff member',
    });
    expect(codeOf(res)).toBe('201');
  });

  it('an Admin can invite with the built-in Employee role', async () => {
    const res = await call(admin, 'post', '/invitations', {
      email: email(),
      displayName: 'Synthetic Invitee',
      roles: [{ roleId: employeeRoleId, scopeType: 'SELF' }],
    });
    expect(codeOf(res)).toBe('201');
  });

  it('an Admin can administer an Employee account (account control is unchanged otherwise)', async () => {
    const target = await createTestUser(app);
    await grantRole(app, target.id, 'EMPLOYEE');
    const res = await call(admin, 'post', `/users/${target.id}/deactivate`, {
      reason: 'Left IOK (synthetic)',
    });
    expect(codeOf(res)).toBe('200');
  });

  it('the exception does not extend to other scopes', async () => {
    const target = await createTestUser(app);
    const res = await call(admin, 'post', '/access/grants', {
      userId: target.id,
      roleId: employeeRoleId,
      scopeType: 'ORGANIZATION',
      reason: 'Trying a wider scope',
    });
    expect(['VALIDATION_FAILED', 'FORBIDDEN']).toContain(codeOf(res));
    // PROGRAM-wide grants stay closed (the scope is not active before Batch 2.8).
    const program = await call(admin, 'post', '/access/grants', {
      userId: target.id,
      roleId: employeeRoleId,
      scopeType: 'PROGRAM',
    });
    expect(codeOf(program)).toBe('VALIDATION_FAILED');
    expect(await prisma.userRoleGrant.count({ where: { userId: target.id } })).toBe(0);
  });

  it('the exception does not extend to custom roles (SELF or organization-wide)', async () => {
    const selfRole = await customRole(['workforce.read_protected'], ['SELF']);
    const copyOfEmployee = await customRole(
      ['users.read', 'workforce.read', 'workforce.read_protected'],
      ['SELF'],
    );
    const hrOfficer = await customRole(
      ['workforce.read', 'workforce.manage', 'workforce.read_protected'],
      ['ORGANIZATION'],
    );
    const target = await createTestUser(app);
    for (const [role, scopeType] of [
      [selfRole, 'SELF'],
      [copyOfEmployee, 'SELF'],
      [hrOfficer, 'ORGANIZATION'],
    ] as const) {
      expect(
        codeOf(
          await call(admin, 'post', '/access/grants', {
            userId: target.id,
            roleId: role,
            scopeType,
          }),
        ),
      ).toBe('FORBIDDEN');
      expect(
        codeOf(
          await call(admin, 'post', '/invitations', {
            email: email(),
            displayName: 'Synthetic Invitee',
            roles: [{ roleId: role, scopeType }],
          }),
        ),
      ).toBe('FORBIDDEN');
    }
    expect(await prisma.userRoleGrant.count({ where: { userId: target.id } })).toBe(0);
    // Admins cannot define roles at all, and nobody can alter the built-in Employee role.
    expect(
      codeOf(
        await call(admin, 'post', '/access/roles', {
          name: `Admin role ${randomUUID().slice(0, 8)}`,
          permissionKeys: ['workforce.read_protected'],
          grantableScopes: ['SELF'],
        }),
      ),
    ).toBe('FORBIDDEN');
    const altered = await call(owner, 'patch', `/access/roles/${employeeRoleId}`, {
      version: 1,
      permissionKeys: ['workforce.read_protected', 'workforce.read_minors'],
    });
    expect(altered.status).toBeGreaterThanOrEqual(400);
    await expect(
      prisma.rolePermission.create({
        data: { roleId: employeeRoleId, permissionKey: 'workforce.read_minors' },
      }),
    ).rejects.toThrow(/built-in roles/);
  });

  it('organization-wide delegation limits still hold for Admins (Payroll Staff, Owner)', async () => {
    const target = await createTestUser(app);
    for (const key of ['PAYROLL_STAFF', 'OWNER'] as const) {
      const res = await call(admin, 'post', '/access/grants', {
        userId: target.id,
        roleId: await roleId(app, key),
        scopeType: 'ORGANIZATION',
      });
      expect(codeOf(res)).toBe('FORBIDDEN');
    }
    // Nobody grants their own account, even the Employee role.
    const self = await call(admin, 'post', '/access/grants', {
      userId: admin.user.id,
      roleId: employeeRoleId,
      scopeType: 'SELF',
    });
    expect(codeOf(self)).toBe('FORBIDDEN');
  });

  it('granting the Employee role gives the Admin no protected access, and the Employee none to others', async () => {
    const created = personCreatedResponseSchema.parse(
      (
        await call(owner, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Amina',
          legalFamilyName: `Del${syntheticLetters()}`,
          ageCategory: 'KNOWN_ADULT',
        })
      ).body,
    );
    const user = await createTestUser(app, { displayName: 'Synthetic New Employee' });
    expect(
      codeOf(
        await call(admin, 'post', '/access/grants', {
          userId: user.id,
          roleId: employeeRoleId,
          scopeType: 'SELF',
          reason: 'New staff member',
        }),
      ),
    ).toBe('201');
    // The Admin still has no protected access.
    expect(codeOf(await call(admin, 'get', `/people/${created.id}/protected-details`))).toBe(
      'FORBIDDEN',
    );
    // The Employee holds read_protected at SELF only, which covers only their own linked
    // Person (Batch 2.5): another Person's protected details and the directory stay closed.
    const employee: Actor = { user, session: await signIn(app, user) };
    expect(codeOf(await call(employee, 'get', `/people/${created.id}/protected-details`))).toBe(
      'NOT_FOUND',
    );
    expect(codeOf(await call(employee, 'get', `/people/${created.id}`))).toBe('NOT_FOUND');
    expect(
      personListResponseSchema.parse((await call(employee, 'get', '/people')).body).total,
    ).toBe(0);
    // Batch 2.5: the self-service Person endpoints exist; this account is not linked to any
    // Person (nothing is ever matched by email or name), so there is nothing to show.
    expect(codeOf(await call(employee, 'get', '/me/person'))).toBe('NOT_FOUND');
    expect(codeOf(await call(employee, 'get', '/me/person/protected-details'))).toBe('NOT_FOUND');
  });
});
