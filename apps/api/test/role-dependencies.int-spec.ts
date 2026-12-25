import type { INestApplication } from '@nestjs/common';
import { effectiveAccessResponseSchema, roleSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { workClient } from './support/work.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Decision B13-4 (approved 2026-11-08): in a role, organization-wide `workforce.manage` requires
 * `workforce.read`. Role definitions are validated on creation and on every edit; a role created
 * before the rule (simulated here with a direct insert) confers no `workforce.manage` until an
 * Owner corrects it, and nothing is ever added to it automatically.
 */
describe('role permission dependencies (B13-4, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (B13-4)');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin (B13-4)');
  });

  afterAll(async () => {
    await app.close();
  });

  const permissionsOf = async (roleId: string) =>
    (await prisma.rolePermission.findMany({ where: { roleId }, select: { permissionKey: true } }))
      .map((p) => p.permissionKey)
      .sort();

  it('a new role with workforce.manage but not workforce.read is refused (400)', async () => {
    const res = w.problem(
      await w.call(owner, 'post', '/access/roles', {
        name: `Manage only ${w.letters()}`,
        permissionKeys: ['workforce.manage'],
        grantableScopes: ['ORGANIZATION'],
      }),
      400,
      'VALIDATION_FAILED',
    );
    expect(JSON.stringify(res)).toMatch(/workforce\.manage requires workforce\.read/);
  });

  it('a compliant role is created; removing workforce.read from it is refused and changes nothing', async () => {
    const role = roleSchema.parse(
      w.ok(
        await w.call(owner, 'post', '/access/roles', {
          name: `Person manager ${w.letters()}`,
          permissionKeys: ['workforce.read', 'workforce.manage'],
          grantableScopes: ['ORGANIZATION'],
        }),
        201,
      ).body,
    );
    w.problem(
      await w.call(owner, 'patch', `/access/roles/${role.id}`, {
        version: role.version,
        permissionKeys: ['workforce.manage'],
      }),
      400,
      'VALIDATION_FAILED',
    );
    expect(await permissionsOf(role.id)).toEqual(['workforce.manage', 'workforce.read']);
  });

  describe('a role created before the rule (manage without read)', () => {
    let legacy: string;
    let holder: Actor;

    beforeAll(async () => {
      legacy = (
        await prisma.role.create({
          data: {
            name: `Legacy manage-only ${w.letters()}`,
            kind: 'CUSTOM',
            grantableScopes: ['ORGANIZATION'],
            permissions: { create: [{ permissionKey: 'workforce.manage' }] },
          },
          select: { id: true },
        })
      ).id;
      const user = await createTestUser(app, { displayName: 'Synthetic legacy role holder' });
      await grantRole(app, user.id, { id: legacy }, 'ORGANIZATION');
      holder = { user, session: await signIn(app, user) };
    });

    it('confers no workforce.manage (fail closed) and is not broadened', async () => {
      const me = effectiveAccessResponseSchema.parse(
        w.ok(await w.call(holder, 'get', '/access/me'), 200).body,
      );
      expect(me.permissions.map((p) => p.key)).not.toContain('workforce.manage');
      w.problem(
        await w.call(holder, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Amina',
          legalFamilyName: `Legacy${w.letters()}`,
          ageCategory: 'KNOWN_ADULT',
        }),
        403,
        'FORBIDDEN',
      );
      // Nothing was added to the role.
      expect(await permissionsOf(legacy)).toEqual(['workforce.manage']);
    });

    it('an edit that keeps it non-compliant is refused; the Owner corrects it explicitly', async () => {
      const current = await prisma.role.findUniqueOrThrow({ where: { id: legacy } });
      w.problem(
        await w.call(owner, 'patch', `/access/roles/${legacy}`, {
          version: current.version,
          name: `${current.name} renamed`,
        }),
        400,
        'VALIDATION_FAILED',
      );
      const fixed = roleSchema.parse(
        w.ok(
          await w.call(owner, 'patch', `/access/roles/${legacy}`, {
            version: current.version,
            permissionKeys: ['workforce.read', 'workforce.manage'],
          }),
          200,
        ).body,
      );
      expect(fixed.version).toBe(current.version + 1);
      // Now compliant, it confers both on the next request (as any role edit does), and with
      // them the MFA requirement of organization-wide access: the old session must step up.
      w.problem(
        await w.call(holder, 'post', '/people', {
          employeeId: nextEmployeeId(),
          legalGivenNames: 'Amina',
          legalFamilyName: `Fixed${w.letters()}`,
          ageCategory: 'KNOWN_ADULT',
        }),
        403,
        'MFA_REQUIRED',
      );
      holder = { user: holder.user, session: await signIn(app, holder.user) };
      const created = await w.call(holder, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: 'Amina',
        legalFamilyName: `Fixed${w.letters()}`,
        ageCategory: 'KNOWN_ADULT',
      });
      expect(created.status, created.text).toBe(201);
    });
  });

  it('reactivating a role that breaks the rule is refused until it is corrected (re-review A2)', async () => {
    const role = (
      await prisma.role.create({
        data: {
          name: `Inactive legacy ${w.letters()}`,
          kind: 'CUSTOM',
          isActive: false,
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'workforce.manage' }] },
        },
        select: { id: true },
      })
    ).id;
    w.problem(
      await w.call(owner, 'post', `/access/roles/${role}/activate`, { reason: 'Synthetic' }),
      400,
      'VALIDATION_FAILED',
    );
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role } })).isActive).toBe(false);
    // Deactivating is always allowed (it removes access).
    expect(await permissionsOf(role)).toEqual(['workforce.manage']);
  });

  it('delegation is unchanged: an Admin cannot define roles at all, and grants only what they hold', async () => {
    w.problem(
      await w.call(admin, 'post', '/access/roles', {
        name: `Admin-defined ${w.letters()}`,
        permissionKeys: ['workforce.read', 'workforce.manage'],
        grantableScopes: ['ORGANIZATION'],
      }),
      403,
      'FORBIDDEN',
    );
    // An Admin may grant a compliant role whose permissions they hold.
    const role = roleSchema.parse(
      w.ok(
        await w.call(owner, 'post', '/access/roles', {
          name: `Delegable manager ${w.letters()}`,
          permissionKeys: ['workforce.read', 'workforce.manage'],
          grantableScopes: ['ORGANIZATION'],
        }),
        201,
      ).body,
    );
    const target = await createTestUser(app, { displayName: 'Synthetic grantee (B13-4)' });
    w.ok(
      await w.call(admin, 'post', '/access/grants', {
        userId: target.id,
        roleId: role.id,
        scopeType: 'ORGANIZATION',
        reason: 'Synthetic',
      }),
      201,
    );
  });
});
