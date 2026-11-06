import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PERMISSIONS, SYSTEM_ROLES } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp } from './helpers.js';
import { grantRole, roleId } from './support/access.js';
import { createTestUser } from './support/identity.js';

describe('access-control catalogue and database rules (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('catalogue is identical in code and database', () => {
    it('has exactly the code-defined permissions with the same metadata', async () => {
      const rows = await prisma.permission.findMany({ orderBy: { key: 'asc' } });
      const expected = [...PERMISSIONS]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((p) => ({
          key: p.key,
          resource: p.key.slice(0, p.key.lastIndexOf('.')),
          action: p.key.slice(p.key.lastIndexOf('.') + 1),
          description: p.description,
          allowedScopes: [...p.allowedScopes],
          sensitivity: p.sensitivity,
          delegable: p.delegable,
          status: p.status,
        }));
      expect(rows).toEqual(expected);
    });

    it('has exactly the code-defined built-in roles and permission sets', async () => {
      const roles = await prisma.role.findMany({
        where: { kind: 'SYSTEM' },
        include: { permissions: { select: { permissionKey: true } } },
        orderBy: { key: 'asc' },
      });
      expect(
        roles.map((r) => ({
          key: r.key,
          name: r.name,
          description: r.description,
          isActive: r.isActive,
          grantableScopes: r.grantableScopes,
          permissions: r.permissions.map((p) => p.permissionKey).sort(),
        })),
      ).toEqual(
        Object.values(SYSTEM_ROLES)
          .sort((a, b) => a.key.localeCompare(b.key))
          .map((r) => ({
            key: r.key,
            name: r.name,
            description: r.description,
            isActive: true,
            grantableScopes: [...r.grantableScopes],
            permissions: [...r.permissions].sort(),
          })),
      );
    });
  });

  describe('database protections', () => {
    it('refuses non-delegable permissions on any role but OWNER', async () => {
      const role = await prisma.role.create({
        data: { name: `Custom ${randomUUID()}`, kind: 'CUSTOM', grantableScopes: ['ORGANIZATION'] },
      });
      await expect(
        prisma.rolePermission.create({ data: { roleId: role.id, permissionKey: 'roles.manage' } }),
      ).rejects.toThrow(/not delegable/);
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionKey: 'roles.read' },
      });
    });

    it('refuses changes to built-in roles outside a migration', async () => {
      const adminId = await roleId(app, 'ADMIN');
      await expect(
        prisma.role.update({ where: { id: adminId }, data: { description: 'tampered' } }),
      ).rejects.toThrow(/built-in role ADMIN can only be changed by a migration/);
      await expect(
        prisma.rolePermission.create({ data: { roleId: adminId, permissionKey: 'audit.read' } }),
      ).rejects.toThrow(/built-in roles can only be changed by a migration/);
      await expect(
        prisma.rolePermission.delete({
          where: { roleId_permissionKey: { roleId: adminId, permissionKey: 'roles.read' } },
        }),
      ).rejects.toThrow(/built-in roles can only be changed by a migration/);
    });

    it('lets a migration change built-in roles only with the explicit setting', async () => {
      const adminId = await roleId(app, 'ADMIN');
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('iok.allow_system_role_change', 'on', true)`;
        await tx.$executeRaw`UPDATE roles SET updated_at = updated_at WHERE id = ${adminId}::uuid`;
      });
      // The setting was transaction-local: blocked again afterwards.
      await expect(
        prisma.$executeRaw`UPDATE roles SET updated_at = updated_at WHERE id = ${adminId}::uuid`,
      ).rejects.toThrow(/can only be changed by a migration/);
    });

    it('never deletes roles or grants', async () => {
      const role = await prisma.role.create({
        data: { name: `Custom ${randomUUID()}`, kind: 'CUSTOM', grantableScopes: ['ORGANIZATION'] },
      });
      await expect(prisma.role.delete({ where: { id: role.id } })).rejects.toThrow(/never deleted/);
      const user = await createTestUser(app);
      const grantId = await grantRole(app, user.id, { id: role.id });
      await expect(prisma.userRoleGrant.delete({ where: { id: grantId } })).rejects.toThrow(
        /revoked, never deleted/,
      );
    });

    it('enforces scope ids, built-in role activity and one active grant per role and scope', async () => {
      const user = await createTestUser(app);
      // DEPARTMENT is inert: refused by the scope-reference trigger (Batch 2.8) before the
      // scope check is even reached; with a scope id it is refused the same way.
      await expect(grantRole(app, user.id, 'ADMIN', 'DEPARTMENT')).rejects.toThrow(
        /DEPARTMENT scope cannot be granted/,
      );
      await expect(
        grantRole(app, user.id, 'ADMIN', 'DEPARTMENT', { scopeId: randomUUID() }),
      ).rejects.toThrow(/DEPARTMENT scope cannot be granted/);
      await expect(
        grantRole(app, user.id, 'ADMIN', 'ORGANIZATION', { scopeId: randomUUID() }),
      ).rejects.toThrow(/user_role_grants_scope_check/);
      await grantRole(app, user.id, 'ADMIN');
      await expect(grantRole(app, user.id, 'ADMIN')).rejects.toThrow(
        /user_role_grants_active_unique_idx|Unique constraint/i,
      );
      await expect(
        prisma.$executeRaw`UPDATE roles SET is_active = false WHERE key = 'EMPLOYEE'`,
      ).rejects.toThrow(/can only be changed by a migration|roles_system_active_check/);
    });

    describe('last active Owner (trigger, independent of the application)', () => {
      async function onlyOwner() {
        const owner = await createTestUser(app, { displayName: 'Last Owner' });
        const grantId = await grantRole(app, owner.id, 'OWNER');
        // Earlier tests leave Owners behind (grants are never deleted): retire them so this
        // user is the only active Owner. Allowed, because this one remains.
        await prisma.$executeRaw`
          UPDATE users SET status = 'DEACTIVATED'
          WHERE status = 'ACTIVE' AND id <> ${owner.id}::uuid AND id IN (
            SELECT g.user_id FROM user_role_grants g JOIN roles r ON r.id = g.role_id
            WHERE r.key = 'OWNER' AND g.revoked_at IS NULL)`;
        return { owner, grantId };
      }

      it('refuses to revoke the last active Owner grant', async () => {
        const { grantId } = await onlyOwner();
        await expect(
          prisma.userRoleGrant.update({
            where: { id: grantId },
            data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
          }),
        ).rejects.toThrow(/last active Owner cannot be removed/);
      });

      it('refuses to deactivate the last active Owner account', async () => {
        const { owner } = await onlyOwner();
        await expect(
          prisma.user.update({ where: { id: owner.id }, data: { status: 'DEACTIVATED' } }),
        ).rejects.toThrow(/last active Owner cannot be removed/);
      });

      it('allows removing one of two Owners, then protects the remaining one', async () => {
        const { owner } = await onlyOwner();
        const second = await createTestUser(app);
        const secondGrant = await grantRole(app, second.id, 'OWNER');
        await prisma.userRoleGrant.update({
          where: { id: secondGrant },
          data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
        });
        await expect(
          prisma.user.update({ where: { id: owner.id }, data: { status: 'DEACTIVATED' } }),
        ).rejects.toThrow(/last active Owner/);
      });
    });
  });
});
