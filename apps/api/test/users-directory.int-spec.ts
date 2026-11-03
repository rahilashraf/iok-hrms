import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  invitationIssuedResponseSchema,
  problemDetailsSchema,
  userDetailSchema,
  userListResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import {
  authed,
  invitationBody,
  NEW_PASSWORD,
  publicPost,
  tokenFromLink,
} from './support/invitations.js';

/** Every key in a JSON document, recursively. */
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, into));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      keysOf(v, into);
    }
  }
  return into;
}

const FORBIDDEN_KEYS = /hash|token|password|secret|cookie|csrf|failedLogin/i;

describe('user directory (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  /** Unique marker so searches only see this file's users in the shared test database. */
  const tag = `dir${randomUUID().slice(0, 8)}`;
  const people: { id: string; email: string; displayName: string }[] = [];

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER']);
    admin = await actorWith(app, ['ADMIN']);
    for (const [i, name] of ['Charlie', 'alice', 'Bob', 'Dana', 'Eve'].entries()) {
      const user = await createTestUser(app, {
        email: `${name.toLowerCase()}.${tag}@example.test`,
        displayName: `${name} ${tag}`,
        status: i === 4 ? 'DEACTIVATED' : 'ACTIVE',
      });
      people.push({ id: user.id, email: user.email, displayName: `${name} ${tag}` });
    }
    await grantRole(app, people[0]?.id ?? '', 'ADMIN');
    await grantRole(app, people[1]?.id ?? '', 'EMPLOYEE');
    // A deactivated account that still has an unrevoked grant (e.g. data from before
    // deactivation revoked grants): it must still show no effective permissions.
    await grantRole(app, people[4]?.id ?? '', 'EMPLOYEE');
  });

  afterAll(async () => {
    await app.close();
  });

  const list = (actor: Actor, query: string) => authed(app, actor).get(`/users?${query}`);

  describe('listing', () => {
    it('requires organisation-wide users.read', async () => {
      expect((await list(owner, `q=${tag}`)).status).toBe(200);
      expect((await list(admin, `q=${tag}`)).status).toBe(200);
      // Employees hold users.read only for themselves; Payroll Staff not at all.
      expect((await list(await actorWith(app, ['EMPLOYEE']), `q=${tag}`)).status).toBe(403);
      expect((await list(await actorWith(app, ['PAYROLL_STAFF']), `q=${tag}`)).status).toBe(403);
    });

    it('searches name or email case-insensitively, sorted stably by display name', async () => {
      const res = await list(admin, `q=${tag.toUpperCase()}`).expect(200);
      const body = userListResponseSchema.parse(res.body);
      expect(body.total).toBe(5);
      expect(body.users.map((u) => u.displayName.split(' ')[0])).toEqual([
        'alice',
        'Bob',
        'Charlie',
        'Dana',
        'Eve',
      ]);
      const byEmail = userListResponseSchema.parse(
        (await list(admin, `q=bob.${tag}@`).expect(200)).body,
      );
      expect(byEmail.users.map((u) => u.id)).toEqual([people[2]?.id]);
    });

    it('treats LIKE wildcards in the search literally', async () => {
      for (const q of ['%', '_', '%25%25', '\\']) {
        const res = await list(admin, `q=${encodeURIComponent(q)}${encodeURIComponent(tag)}`);
        expect(res.status).toBe(200);
        expect(userListResponseSchema.parse(res.body).total).toBe(0);
      }
    });

    it('paginates with a stable order and an accurate total', async () => {
      const pages = [];
      for (const page of [1, 2, 3]) {
        const res = await list(admin, `q=${tag}&pageSize=2&page=${page}&sort=email&order=desc`);
        pages.push(userListResponseSchema.parse(res.body));
      }
      expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
      expect(pages.map((p) => p.users.length)).toEqual([2, 2, 1]);
      const emails = pages.flatMap((p) => p.users.map((u) => u.email));
      expect(emails).toEqual([...people.map((p) => p.email)].sort().reverse());
      const beyond = userListResponseSchema.parse(
        (await list(admin, `q=${tag}&pageSize=2&page=9`)).body,
      );
      expect(beyond).toMatchObject({ users: [], total: 5, page: 9 });
    });

    it('filters by status and by a currently effective role', async () => {
      const deactivated = userListResponseSchema.parse(
        (await list(admin, `q=${tag}&status=DEACTIVATED`)).body,
      );
      expect(deactivated.users.map((u) => u.id)).toEqual([people[4]?.id]);

      const adminRole = await prisma.role.findUniqueOrThrow({ where: { key: 'ADMIN' } });
      const admins = userListResponseSchema.parse(
        (await list(admin, `q=${tag}&roleId=${adminRole.id}`)).body,
      );
      expect(admins.users.map((u) => u.id)).toEqual([people[0]?.id]);
      expect(admins.users[0]?.roles).toEqual([
        expect.objectContaining({ roleKey: 'ADMIN', scopeType: 'ORGANIZATION' }),
      ]);

      // A revoked grant no longer matches.
      await prisma.userRoleGrant.updateMany({
        where: { userId: people[0]?.id, roleId: adminRole.id },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      expect(
        userListResponseSchema.parse((await list(admin, `q=${tag}&roleId=${adminRole.id}`)).body)
          .total,
      ).toBe(0);
    });

    it('validates query parameters', async () => {
      for (const query of [
        'pageSize=0',
        'pageSize=101',
        'page=0',
        'page=-1',
        'page=1.5',
        'sort=passwordHash',
        'order=sideways',
        'status=GONE',
        'roleId=not-a-uuid',
        `q=${'x'.repeat(101)}`,
        'unknown=1',
      ]) {
        const res = await list(admin, query);
        expect({ query, status: res.status }).toEqual({ query, status: 400 });
        expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
      }
    });

    it('never returns credentials, tokens or session values', async () => {
      const res = await list(admin, `q=${tag}`).expect(200);
      expect([...keysOf(res.body)].filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
      expect(res.text).not.toMatch(/argon2/);
    });
  });

  describe('detail', () => {
    it('shows account metadata, roles, effective permissions and grant history', async () => {
      const res = await authed(app, admin).get(`/users/${people[0]?.id}`).expect(200);
      const detail = userDetailSchema.parse(res.body);
      expect(detail).toMatchObject({
        id: people[0]?.id,
        status: 'ACTIVE',
        credentialState: 'PASSWORD_SET',
        version: 1,
        pendingInvitation: null,
        activatedAt: null,
        lockedUntil: null,
      });
      expect(detail.grants?.length).toBeGreaterThanOrEqual(1);
      expect(detail.grants?.[0]).toMatchObject({ roleKey: 'ADMIN', revocationReason: 'REVOKED' });
      expect([...keysOf(res.body)].filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);

      const employee = userDetailSchema.parse(
        (await authed(app, admin).get(`/users/${people[1]?.id}`)).body,
      );
      expect(employee.effectivePermissions.map((p) => p.key)).toContain('leave.request');
      expect(employee.effectivePermissions.every((p) => p.scopes.includes('SELF'))).toBe(true);

      const deactivated = userDetailSchema.parse(
        (await authed(app, admin).get(`/users/${people[4]?.id}`)).body,
      );
      expect(deactivated.effectivePermissions).toEqual([]);
    });

    it('shows a pending invitation, then the activation time', async () => {
      const res = await authed(app, owner)
        .post('/invitations', await invitationBody(app, ['EMPLOYEE']))
        .expect(201);
      const invitation = invitationIssuedResponseSchema.parse(res.body);
      const pending = userDetailSchema.parse(
        (await authed(app, admin).get(`/users/${invitation.invitation.userId}`)).body,
      );
      expect(pending.status).toBe('INVITED');
      expect(pending.pendingInvitation).toMatchObject({
        id: invitation.invitation.id,
        expired: false,
      });

      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(invitation.activationUrl),
        password: NEW_PASSWORD,
      }).expect(200);
      const active = userDetailSchema.parse(
        (await authed(app, admin).get(`/users/${invitation.invitation.userId}`)).body,
      );
      expect(active.pendingInvitation).toBeNull();
      expect(active.activatedAt).not.toBeNull();
    });

    it('self-scoped users.read sees only the own account', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const own = await authed(app, employee).get(`/users/${employee.user.id}`).expect(200);
      expect(userDetailSchema.parse(own.body).grants).not.toBeNull(); // grants.read SELF
      expect((await authed(app, employee).get(`/users/${people[0]?.id}`)).status).toBe(403);
      // Unknown IDs are indistinguishable from other people's for a self-scoped reader.
      expect((await authed(app, employee).get(`/users/${randomUUID()}`)).status).toBe(403);
      expect((await authed(app, admin).get(`/users/${randomUUID()}`)).status).toBe(404);
    });

    it('omits grant history for a reader without grants.read', async () => {
      const role = await prisma.role.create({
        data: {
          name: `Directory reader ${tag}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'users.read' }] },
        },
      });
      // Granted before signing in: organisation-wide access requires MFA (Batch 6b), which
      // the sign-in completes; a password-only session would get 403 MFA_REQUIRED.
      const readerUser = await createTestUser(app);
      await grantRole(app, readerUser.id, { id: role.id }, 'ORGANIZATION');
      const reader = { user: readerUser, session: await signIn(app, readerUser) };
      const res = await authed(app, reader).get(`/users/${people[0]?.id}`).expect(200);
      expect(userDetailSchema.parse(res.body).grants).toBeNull();
      // Directory access does not include administration.
      expect(
        (
          await authed(app, reader).patch(`/users/${people[0]?.id}`, {
            version: 1,
            displayName: 'X',
          })
        ).status,
      ).toBe(403);
    });
  });
});
