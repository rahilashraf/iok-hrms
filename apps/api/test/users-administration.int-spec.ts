import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  adminSessionListResponseSchema,
  adminSessionSchema,
  deactivateUserResponseSchema,
  invitationIssuedResponseSchema,
  passwordResetIssuedResponseSchema,
  problemDetailsSchema,
  reactivateUserResponseSchema,
  type SystemRoleKey,
  userDetailSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import {
  authed,
  invitationBody,
  NEW_PASSWORD,
  publicPost,
  tokenFromLink,
} from './support/invitations.js';

const HOUR = 3_600_000;

describe('user administration (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: ManualClock;

  beforeAll(async () => {
    clock = new ManualClock();
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '10000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const target = (roles: SystemRoleKey[] = ['EMPLOYEE']) => actorWith(app, roles, 'Target Person');
  const me = (actor: Actor) =>
    request(httpServer(app)).get('/api/v1/auth/me').set('cookie', actor.session.cookie);
  const login = (email: string, password: string) =>
    request(httpServer(app)).post('/api/v1/auth/login').send({ email, password });
  const detail = async (actor: Actor, userId: string) =>
    userDetailSchema.parse((await authed(app, actor).get(`/users/${userId}`).expect(200)).body);

  async function expectDenied(
    res: request.Response,
    status: number,
    actorId: string,
    reason?: string,
  ) {
    expect(res.status).toBe(status);
    if (reason) {
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'access.escalation_blocked',
            actorUserId: actorId,
            details: { path: ['reason'], equals: reason },
          },
        }),
      ).toBeGreaterThanOrEqual(1);
    }
  }

  describe('profile updates', () => {
    it('changes the display name with optimistic concurrency and audits old and new values', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const user = await target();
      const before = await detail(admin, user.user.id);

      const res = await authed(app, admin)
        .patch(`/users/${user.user.id}`, {
          version: before.version,
          displayName: '  Renamed Person  ',
          reason: 'Name correction',
        })
        .expect(200);
      const after = userDetailSchema.parse(res.body);
      expect(after).toMatchObject({ displayName: 'Renamed Person', version: before.version + 1 });

      const stale = await authed(app, admin).patch(`/users/${user.user.id}`, {
        version: before.version,
        displayName: 'Other Name',
      });
      expect(stale.status).toBe(409);
      expect((await detail(admin, user.user.id)).displayName).toBe('Renamed Person');

      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'identity.user.updated', subjectId: user.user.id },
      });
      expect(audit).toMatchObject({ actorUserId: admin.user.id, reason: 'Name correction' });
      expect(audit.details).toEqual({
        changed: ['displayName'],
        previousDisplayName: 'Target Person',
        newDisplayName: 'Renamed Person',
      });
      // The signed-in user is unaffected.
      await me(user).expect(200);
    });

    it('rejects email changes (deferred until verified email change exists) and other fields', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const before = await detail(owner, user.user.id);
      for (const body of [
        { version: before.version, displayName: 'X', email: `taken.${randomUUID()}@example.test` },
        { version: before.version, displayName: 'X', status: 'ACTIVE' },
        { version: before.version, displayName: '' },
        { version: before.version, displayName: 'y'.repeat(201) },
        { displayName: 'No version' },
      ]) {
        const res = await authed(app, owner).patch(`/users/${user.user.id}`, body);
        expect(res.status).toBe(400);
        expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
      }
      const after = await detail(owner, user.user.id);
      expect(after).toMatchObject({ email: user.user.email, version: before.version });
    });

    it('an Admin cannot edit an Owner or Payroll Staff, nor anyone their own account', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      for (const roles of [['OWNER'], ['PAYROLL_STAFF']] as SystemRoleKey[][]) {
        const victim = await target(roles);
        const res = await authed(app, admin).patch(`/users/${victim.user.id}`, {
          version: 1,
          displayName: 'Hijacked',
        });
        await expectDenied(res, 403, admin.user.id);
        expect((await detail(admin, victim.user.id)).displayName).toBe('Target Person');
      }
      const self = await authed(app, admin).patch(`/users/${admin.user.id}`, {
        version: 1,
        displayName: 'Me',
      });
      await expectDenied(self, 403, admin.user.id, 'own_account');
      const owner = await actorWith(app, ['OWNER']);
      const ownerTarget = await target(['OWNER']);
      await authed(app, owner)
        .patch(`/users/${ownerTarget.user.id}`, { version: 1, displayName: 'Co Owner' })
        .expect(200);
    });

    it('an Admin cannot edit an invited account whose invitation carries the Owner role', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const res = await authed(app, owner)
        .post('/invitations', await invitationBody(app, ['OWNER']))
        .expect(201);
      const { invitation } = invitationIssuedResponseSchema.parse(res.body);
      const patch = await authed(app, admin).patch(`/users/${invitation.userId}`, {
        version: 1,
        displayName: 'Renamed',
      });
      await expectDenied(patch, 403, admin.user.id, 'owner_role_requires_owner');
    });

    it('requires users.manage and returns 404 for unknown accounts', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const res = await authed(app, employee).patch(`/users/${employee.user.id}`, {
        version: 1,
        displayName: 'Self',
      });
      expect(res.status).toBe(403);
      const admin = await actorWith(app, ['ADMIN']);
      const missing = await authed(app, admin).patch(`/users/${randomUUID()}`, {
        version: 1,
        displayName: 'Nobody',
      });
      expect(missing.status).toBe(404);
    });
  });

  describe('deactivation', () => {
    it('ends sessions and grants atomically; nothing can bring the account back silently', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target(['EMPLOYEE', 'ADMIN']);
      const second = await signIn(app, user.user);

      const res = await authed(app, owner)
        .post(`/users/${user.user.id}/deactivate`, { reason: 'Left the organisation' })
        .expect(200);
      const body = deactivateUserResponseSchema.parse(res.body);
      expect(body.ended).toEqual({ grants: 2, signedOut: 2, passwordResets: 0, invitations: 0 });
      expect(body.user).toMatchObject({
        status: 'DEACTIVATED',
        roles: [],
        effectivePermissions: [],
      });
      expect(body.user.grants?.every((g) => g.revocationReason === 'ACCOUNT_DEACTIVATED')).toBe(
        true,
      );

      // Sessions and sign-in dead.
      expect(await prisma.session.count({ where: { userId: user.user.id, revokedAt: null } })).toBe(
        0,
      );
      await request(httpServer(app))
        .get('/api/v1/auth/me')
        .set('cookie', second.cookie)
        .expect(401);
      expect((await login(user.user.email, user.user.password)).status).toBe(401);

      // Nothing can silently reactivate it.
      expect(
        (
          await authed(app, owner).post('/password-resets', {
            userId: user.user.id,
            reason: 'Try again',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await authed(app, owner).post('/invitations', {
            ...(await invitationBody(app, ['EMPLOYEE'])),
            email: user.user.email,
          })
        ).status,
      ).toBe(409);
      expect(
        (await authed(app, owner).post(`/users/${user.user.id}/deactivate`, { reason: 'Again' }))
          .status,
      ).toBe(409);
      // Roles cannot be granted to it either.
      expect(
        (
          await authed(app, owner).post('/access/grants', {
            userId: user.user.id,
            roleId: (await prisma.role.findUniqueOrThrow({ where: { key: 'EMPLOYEE' } })).id,
            scopeType: 'SELF',
          })
        ).status,
      ).toBe(409);

      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'identity.user.deactivated', subjectId: user.user.id },
      });
      expect(audit).toMatchObject({ actorUserId: owner.user.id, reason: 'Left the organisation' });
      expect(audit.details).toMatchObject({ previousStatus: 'ACTIVE', revokedGrants: 2 });
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'access.grant.revoked',
            subjectId: user.user.id,
            details: { path: ['viaDeactivation'], equals: true },
          },
        }),
      ).toBe(2);
    });

    it('revokes a pending password-reset link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const reset = passwordResetIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/password-resets', { userId: user.user.id, reason: 'Forgot password' })
            .expect(201)
        ).body,
      );
      const res = await authed(app, owner)
        .post(`/users/${user.user.id}/deactivate`, { reason: 'Left' })
        .expect(200);
      expect(deactivateUserResponseSchema.parse(res.body).ended.passwordResets).toBe(1);
      expect(
        (await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: reset.reset.id } }))
          .status,
      ).toBe('REVOKED');
      const used = await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(reset.resetUrl),
        password: NEW_PASSWORD,
      });
      expect(problemDetailsSchema.parse(used.body).code).toBe('INVALID_TOKEN');
    });

    it('signs the account out on its next request', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      await me(user).expect(200);
      await authed(app, owner)
        .post(`/users/${user.user.id}/deactivate`, { reason: 'Offboarding' })
        .expect(200);
      await me(user).expect(401);
      expect((await login(user.user.email, user.user.password)).status).toBe(401);
    });

    it('deactivating an invited account revokes its invitation link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const issued = invitationIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/invitations', await invitationBody(app, ['EMPLOYEE']))
            .expect(201)
        ).body,
      );
      const res = await authed(app, owner)
        .post(`/users/${issued.invitation.userId}/deactivate`, { reason: 'No longer joining' })
        .expect(200);
      expect(deactivateUserResponseSchema.parse(res.body).ended.invitations).toBe(1);
      const invitation = await prisma.invitation.findUniqueOrThrow({
        where: { id: issued.invitation.id },
      });
      expect(invitation).toMatchObject({
        status: 'REVOKED',
        revocationReason: 'account_deactivated',
      });
      expect(
        (
          await publicPost(app, '/activation/complete', {
            token: tokenFromLink(issued.activationUrl),
            password: NEW_PASSWORD,
          })
        ).status,
      ).toBe(400);
    });

    it('enforces ownership: Admins cannot deactivate Owners or Payroll Staff; nobody themselves', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      for (const roles of [
        ['OWNER'],
        ['PAYROLL_STAFF'],
        ['EMPLOYEE', 'PAYROLL_STAFF'],
      ] as SystemRoleKey[][]) {
        const victim = await target(roles);
        const res = await authed(app, admin).post(`/users/${victim.user.id}/deactivate`, {
          reason: 'Takeover attempt',
        });
        await expectDenied(res, 403, admin.user.id);
        await me(victim).expect(200);
        expect(
          await prisma.userRoleGrant.count({ where: { userId: victim.user.id, revokedAt: null } }),
        ).toBe(roles.length);
      }
      const self = await authed(app, admin).post(`/users/${admin.user.id}/deactivate`, {
        reason: 'Self',
      });
      await expectDenied(self, 403, admin.user.id, 'own_account');

      const owner = await actorWith(app, ['OWNER']);
      const coOwner = await target(['OWNER']);
      await authed(app, owner)
        .post(`/users/${coOwner.user.id}/deactivate`, { reason: 'Owner leaves' })
        .expect(200);
      const ownerSelf = await authed(app, owner).post(`/users/${owner.user.id}/deactivate`, {
        reason: 'Self',
      });
      expect(ownerSelf.status).toBe(403);
    });

    it('requires users.manage and roles.assign', async () => {
      const role = await prisma.role.create({
        data: {
          name: `Manage only ${randomUUID()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: {
            create: [{ permissionKey: 'users.manage' }, { permissionKey: 'users.read' }],
          },
        },
      });
      // Granted before signing in (organisation-wide access requires MFA, completed by
      // the sign-in helper).
      const managerUser = await createTestUser(app);
      await prisma.userRoleGrant.create({
        data: {
          userId: managerUser.id,
          roleId: role.id,
          scopeType: 'ORGANIZATION',
          validFrom: new Date(Date.UTC(2026, 0, 1)),
          grantedAt: new Date(Date.UTC(2026, 0, 1)),
        },
      });
      const manager = { user: managerUser, session: await signIn(app, managerUser) };
      const victim = await target([]);
      expect(
        (await authed(app, manager).post(`/users/${victim.user.id}/deactivate`, { reason: 'x' }))
          .status,
      ).toBe(403);
      // users.manage alone is enough for a role-less account's profile.
      expect(
        (
          await authed(app, manager).patch(`/users/${victim.user.id}`, {
            version: 1,
            displayName: 'Renamed',
          })
        ).status,
      ).toBe(200);
    });

    it('is atomic: an audit failure leaves the account, grants and sessions untouched', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target(['ADMIN']);
      const audit = app.get(AuditService);
      const original = audit.record.bind(audit);
      vi.spyOn(audit, 'record').mockImplementation(async (event, tx) => {
        if (event.action === 'identity.user.deactivated')
          throw new Error('simulated audit failure');
        return original(event, tx);
      });
      const res = await authed(app, owner).post(`/users/${user.user.id}/deactivate`, {
        reason: 'Will fail',
      });
      expect(res.status).toBe(500);
      vi.restoreAllMocks();
      await me(user).expect(200);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
      expect(row.status).toBe('ACTIVE');
      expect(
        await prisma.userRoleGrant.count({ where: { userId: user.user.id, revokedAt: null } }),
      ).toBe(1);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'access.grant.revoked', subjectId: user.user.id },
        }),
      ).toBe(0);
    });
  });

  describe('reactivation', () => {
    async function deactivated(owner: Actor, roles: SystemRoleKey[] = ['EMPLOYEE']) {
      const user = await target(roles);
      await authed(app, owner)
        .post(`/users/${user.user.id}/deactivate`, { reason: 'Left' })
        .expect(200);
      return user;
    }

    it('restores sign-in only through a new password, and no roles', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await deactivated(owner, ['ADMIN']);
      const res = await authed(app, owner)
        .post(`/users/${user.user.id}/reactivate`, { reason: 'Rejoined' })
        .expect(200);
      const body = reactivateUserResponseSchema.parse(res.body);
      expect(body.user).toMatchObject({
        status: 'ACTIVE',
        credentialState: 'RESET_REQUIRED',
        roles: [],
        effectivePermissions: [],
      });
      expect(body.delivery).toEqual({ channel: 'MANUAL', delivered: false });

      // The old password never works again.
      expect((await login(user.user.email, user.user.password)).status).toBe(401);
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(body.resetUrl),
        password: NEW_PASSWORD,
      }).expect(200);
      const session = await signIn(app, { email: user.user.email, password: NEW_PASSWORD });
      const access = await request(httpServer(app))
        .get('/api/v1/access/me')
        .set('cookie', session.cookie)
        .expect(200);
      expect(access.body).toEqual({ roles: [], permissions: [] });
      // Revoked grants stay revoked.
      expect(
        await prisma.userRoleGrant.count({ where: { userId: user.user.id, revokedAt: null } }),
      ).toBe(0);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'identity.user.reactivated', subjectId: user.user.id },
        }),
      ).toBe(1);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'identity.password_reset.issued', subjectId: user.user.id },
        }),
      ).toBe(1);
    });

    it('needs the authority the account had: an Admin cannot reactivate a former Owner or Payroll Staff', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      for (const roles of [['OWNER'], ['PAYROLL_STAFF']] as SystemRoleKey[][]) {
        const former = await deactivated(owner, roles);
        const res = await authed(app, admin).post(`/users/${former.user.id}/reactivate`, {
          reason: 'Back',
        });
        await expectDenied(res, 403, admin.user.id);
        expect(
          (await prisma.user.findUniqueOrThrow({ where: { id: former.user.id } })).status,
        ).toBe('DEACTIVATED');
      }
      const employee = await deactivated(owner, ['EMPLOYEE']);
      await authed(app, admin)
        .post(`/users/${employee.user.id}/reactivate`, { reason: 'Back' })
        .expect(200);
    });

    it('only deactivated accounts can be reactivated', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const res = await authed(app, owner).post(`/users/${user.user.id}/reactivate`, {
        reason: 'Already active',
      });
      expect(res.status).toBe(409);
    });

    it('an account deactivated while invited can be reactivated through a reset link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const issued = invitationIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/invitations', await invitationBody(app, ['EMPLOYEE']))
            .expect(201)
        ).body,
      );
      const userId = issued.invitation.userId;
      await authed(app, owner)
        .post(`/users/${userId}/deactivate`, { reason: 'Paused' })
        .expect(200);
      const body = reactivateUserResponseSchema.parse(
        (await authed(app, owner).post(`/users/${userId}/reactivate`, { reason: 'Resume' })).body,
      );
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(body.resetUrl),
        password: NEW_PASSWORD,
      }).expect(200);
      await signIn(app, { email: issued.invitation.email, password: NEW_PASSWORD });
      // The old invitation stays dead.
      expect(
        (
          await publicPost(app, '/activation/complete', {
            token: tokenFromLink(issued.activationUrl),
            password: NEW_PASSWORD,
          })
        ).status,
      ).toBe(400);
    });
  });

  describe('session administration', () => {
    it('lists session metadata without tokens, and revokes one or all', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const second = await signIn(app, user.user);
      const third = await signIn(app, user.user);
      await request(httpServer(app))
        .post('/api/v1/auth/logout')
        .set('cookie', third.cookie)
        .set('x-csrf-token', third.csrfToken)
        .expect(204);

      const listed = await authed(app, owner).get(`/users/${user.user.id}/sessions`).expect(200);
      const sessions = adminSessionListResponseSchema.parse(listed.body).sessions;
      expect(sessions.map((s) => s.state).sort()).toEqual(['ACTIVE', 'ACTIVE', 'REVOKED']);
      expect(listed.text).not.toMatch(/token|hash/i);
      expect(listed.text).not.toContain(user.session.cookie.split('=')[1] ?? 'none');

      const one = await authed(app, owner)
        .post(`/users/${user.user.id}/sessions/${second.body.session.id}/revoke`, {
          reason: 'Lost device',
        })
        .expect(200);
      expect(adminSessionSchema.parse(one.body)).toMatchObject({
        state: 'REVOKED',
        revokedReason: 'ADMIN_REVOKED',
      });
      await request(httpServer(app))
        .get('/api/v1/auth/me')
        .set('cookie', second.cookie)
        .expect(401);
      await me(user).expect(200);

      // Already revoked, or another user's session: 404.
      expect(
        (
          await authed(app, owner).post(
            `/users/${user.user.id}/sessions/${second.body.session.id}/revoke`,
            { reason: 'Again' },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await authed(app, owner).post(
            `/users/${user.user.id}/sessions/${owner.session.body.session.id}/revoke`,
            { reason: 'Wrong user' },
          )
        ).status,
      ).toBe(404);
      await me(owner).expect(200);

      const all = await authed(app, owner)
        .post(`/users/${user.user.id}/sessions/revoke-all`, { reason: 'Compromised' })
        .expect(200);
      expect(all.body).toEqual({ revokedCount: 1 });
      await me(user).expect(401);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: { in: ['identity.user.session_revoked', 'identity.user.sessions_revoked'] },
            actorUserId: owner.user.id,
          },
        }),
      ).toBe(2);
    });

    it('marks expired sessions', async () => {
      const user = await target();
      clock.advance(13 * HOUR);
      try {
        const fresh = await actorWith(app, ['OWNER']);
        const listed = adminSessionListResponseSchema.parse(
          (await authed(app, fresh).get(`/users/${user.user.id}/sessions`).expect(200)).body,
        );
        expect(listed.sessions.map((s) => s.state)).toEqual(['EXPIRED']);
      } finally {
        clock.advance(-13 * HOUR);
      }
    });

    it('an Admin cannot view or end Owner or Payroll Staff sessions; nobody their own here', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      for (const roles of [['OWNER'], ['PAYROLL_STAFF']] as SystemRoleKey[][]) {
        const victim = await target(roles);
        expect((await authed(app, admin).get(`/users/${victim.user.id}/sessions`)).status).toBe(
          403,
        );
        await expectDenied(
          await authed(app, admin).post(`/users/${victim.user.id}/sessions/revoke-all`, {
            reason: 'x',
          }),
          403,
          admin.user.id,
        );
        await expectDenied(
          await authed(app, admin).post(
            `/users/${victim.user.id}/sessions/${victim.session.body.session.id}/revoke`,
            { reason: 'x' },
          ),
          403,
          admin.user.id,
        );
        await me(victim).expect(200);
      }
      expect((await authed(app, admin).get(`/users/${admin.user.id}/sessions`)).status).toBe(403);
      const employee = await actorWith(app, ['EMPLOYEE']);
      expect((await authed(app, employee).get(`/users/${employee.user.id}/sessions`)).status).toBe(
        403,
      );
    });
  });

  describe('password reset integration', () => {
    it('an Admin cannot reset an account after it gains a role beyond their own', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const user = await target();
      await authed(app, owner)
        .post('/access/grants', {
          userId: user.user.id,
          roleId: (await prisma.role.findUniqueOrThrow({ where: { key: 'PAYROLL_STAFF' } })).id,
          scopeType: 'ORGANIZATION',
        })
        .expect(201);
      const res = await authed(app, admin).post('/password-resets', {
        userId: user.user.id,
        reason: 'Takeover',
      });
      await expectDenied(res, 403, admin.user.id, 'exceeds_actor_permissions');
    });

    it('counts grants that are not yet effective (future-dated) as authority to protect', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const user = await target();
      await prisma.userRoleGrant.create({
        data: {
          userId: user.user.id,
          roleId: (await prisma.role.findUniqueOrThrow({ where: { key: 'OWNER' } })).id,
          scopeType: 'ORGANIZATION',
          validFrom: new Date(clock.nowMs() + 24 * HOUR),
          grantedAt: clock.now(),
          grantedById: owner.user.id,
        },
      });
      const res = await authed(app, admin).post(`/users/${user.user.id}/deactivate`, {
        reason: 'Before it starts',
      });
      await expectDenied(res, 403, admin.user.id, 'owner_role_requires_owner');
    });
  });
});
