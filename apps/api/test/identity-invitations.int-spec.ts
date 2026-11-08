import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import {
  activationPreviewResponseSchema,
  invitationIssuedResponseSchema,
  invitationListResponseSchema,
  invitationSummarySchema,
  problemDetailsSchema,
} from '@iok/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashOneTimeToken } from '../src/identity/account-links.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import request from 'supertest';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { actorWith, grantRole, roleId } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import {
  authed,
  invitationBody,
  inviteeEmail,
  NEW_PASSWORD,
  persistedAnywhere,
  publicPost,
  tokenFromLink,
} from './support/invitations.js';

const HOUR = 3_600_000;

describe('invitations and account activation (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clock: ManualClock;
  const logs = new LogCapture();

  beforeAll(async () => {
    clock = new ManualClock();
    app = await startApp(
      testConfig({
        LOG_LEVEL: 'debug',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '10000',
        INVITATION_TTL_HOURS: '72',
        APP_PUBLIC_URL: 'http://localhost:3000',
      }),
      { clock, logDestination: logs },
    );
    prisma = app.get(PrismaService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  async function invite(actor: Awaited<ReturnType<typeof actorWith>>, body: object) {
    const res = await authed(app, actor).post('/invitations', body);
    return res;
  }

  async function issued(actor: Awaited<ReturnType<typeof actorWith>>, body: object) {
    const res = await invite(actor, body);
    expect(res.status, res.text).toBe(201);
    const parsed = invitationIssuedResponseSchema.parse(res.body);
    return { ...parsed, token: tokenFromLink(parsed.activationUrl) };
  }

  const complete = (token: string, password = NEW_PASSWORD) =>
    publicPost(app, '/activation/complete', { token, password });

  describe('creating', () => {
    it('Owner invites Payroll Staff: INVITED account, no credential or grants, one-time link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const body = await invitationBody(app, ['PAYROLL_STAFF']);
      const result = await issued(owner, { ...body, reason: 'New payroll coordinator' });

      expect(result.delivery).toEqual({ channel: 'MANUAL', delivered: false });
      expect(result.activationUrl).toMatch(
        /^http:\/\/localhost:3000\/activate#token=[A-Za-z0-9_-]{43}$/,
      );
      expect(result.invitation).toMatchObject({
        email: body.email,
        purpose: 'INVITE',
        status: 'PENDING',
        expired: false,
        invitedById: owner.user.id,
        roles: [{ roleKey: 'PAYROLL_STAFF', scopeType: 'ORGANIZATION' }],
      });
      expect(new Date(result.invitation.expiresAt).getTime() - clock.nowMs()).toBe(72 * HOUR);

      const user = await prisma.user.findUniqueOrThrow({
        where: { email: body.email },
        include: { passwordCredential: true, roleGrants: true },
      });
      expect(user).toMatchObject({ status: 'INVITED', credentialState: 'NONE' });
      expect(user.passwordCredential).toBeNull();
      expect(user.roleGrants).toEqual([]);

      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'identity.invitation.created', subjectId: user.id },
      });
      expect(audit).toMatchObject({
        actorUserId: owner.user.id,
        reason: 'New payroll coordinator',
      });
      expect(audit.details).toMatchObject({
        invitationId: result.invitation.id,
        roles: [{ roleKey: 'PAYROLL_STAFF', scopeType: 'ORGANIZATION' }],
      });
    });

    it('stores only the SHA-256 hash of the token; the token is nowhere in the database or logs', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const result = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      const row = await prisma.invitation.findUniqueOrThrow({
        where: { id: result.invitation.id },
      });
      expect(Buffer.from(row.tokenHash)).toEqual(Buffer.from(hashOneTimeToken(result.token)));
      expect(row.tokenHash).toHaveLength(32);
      expect(await persistedAnywhere(app, result.token)).toBe(false);
      expect(logs.text()).not.toContain(result.token);
    });

    it('lists invitations without any token, hash or link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const result = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      const res = await authed(app, owner).get('/invitations?status=PENDING').expect(200);
      const list = invitationListResponseSchema.parse(res.body);
      expect(list.invitations.map((i) => i.id)).toContain(result.invitation.id);
      expect(res.text).not.toContain(result.token);
      expect(res.text).not.toMatch(/token|activationUrl|#/i);
    });

    it('Admin may invite within their delegation (Employee, Admin) but not Owner or Payroll Staff', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      expect((await invite(admin, await invitationBody(app, ['EMPLOYEE']))).status).toBe(201);
      expect((await invite(admin, await invitationBody(app, ['ADMIN']))).status).toBe(201);

      for (const [role, reason] of [
        ['OWNER', 'owner_role_requires_owner'],
        ['PAYROLL_STAFF', 'exceeds_actor_permissions'],
      ] as const) {
        const body = await invitationBody(app, [role]);
        const res = await invite(admin, body);
        expect(res.status).toBe(403);
        expect(problemDetailsSchema.parse(res.body).code).toBe('FORBIDDEN');
        // Rolled back: no account was created for the email.
        expect(await prisma.user.count({ where: { email: body.email } })).toBe(0);
        const denied = await prisma.auditEvent.findFirstOrThrow({
          where: {
            action: 'access.escalation_blocked',
            actorUserId: admin.user.id,
            details: { path: ['roleKey'], equals: role },
          },
        });
        expect(denied.outcome).toBe('DENIED');
        expect(denied.details).toMatchObject({ reason, operation: 'invite', roleKey: role });
      }
    });

    it('Owner may invite another Owner', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const result = await issued(owner, await invitationBody(app, ['OWNER']));
      expect(result.invitation.roles[0]?.roleKey).toBe('OWNER');
    });

    it('requires users.manage and roles.assign', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const res = await invite(employee, await invitationBody(app, ['EMPLOYEE']));
      expect(res.status).toBe(403);
      const payroll = await actorWith(app, ['PAYROLL_STAFF']);
      expect((await invite(payroll, await invitationBody(app, ['EMPLOYEE']))).status).toBe(403);
      expect((await authed(app, payroll).get('/invitations')).status).toBe(403);
    });

    it('refuses inactive roles and scopes a role cannot be granted at', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const role = await prisma.role.create({
        data: {
          name: `Inactive ${inviteeEmail()}`,
          kind: 'CUSTOM',
          isActive: false,
          grantableScopes: ['ORGANIZATION'],
        },
      });
      const inactive = await invite(
        owner,
        await invitationBody(app, [{ roleId: role.id, scopeType: 'ORGANIZATION' }]),
      );
      expect(inactive.status).toBe(409);

      const wrongScope = await invite(
        owner,
        await invitationBody(app, [{ roleId: await roleId(app, 'ADMIN'), scopeType: 'SELF' }]),
      );
      expect(wrongScope.status).toBe(400);
      expect(problemDetailsSchema.parse(wrongScope.body).errors?.[0]?.code).toBe(
        'scope_not_grantable',
      );
    });

    it('never changes an existing active or deactivated account (including the actor’s own)', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const existing = await createTestUser(app);
      await grantRole(app, existing.id, 'EMPLOYEE');
      const deactivated = await createTestUser(app, { status: 'DEACTIVATED' });

      for (const email of [existing.email, deactivated.email, owner.user.email]) {
        const res = await invite(owner, { ...(await invitationBody(app, ['ADMIN'])), email });
        expect(res.status).toBe(409);
        expect(problemDetailsSchema.parse(res.body).detail).toBe(
          'An account with this email already exists.',
        );
      }
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: existing.id },
        include: { roleGrants: { include: { role: true } } },
      });
      expect(after.status).toBe('ACTIVE');
      expect(after.roleGrants.map((g) => g.role.key)).toEqual(['EMPLOYEE']);
      expect(await prisma.invitation.count({ where: { userId: existing.id } })).toBe(0);
      // Actor's own account untouched; no self-grant through an invitation.
      expect(await prisma.invitation.count({ where: { userId: owner.user.id } })).toBe(0);
    });

    it('refuses a duplicate pending invitation, but replaces an expired one', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const body = await invitationBody(app, ['EMPLOYEE']);
      const first = await issued(owner, body);

      const duplicate = await invite(owner, body);
      expect(duplicate.status).toBe(409);
      expect(problemDetailsSchema.parse(duplicate.body).detail).toMatch(/already pending/);

      clock.advance(73 * HOUR);
      try {
        // The earlier session has expired by now; a fresh Owner issues the replacement.
        const second = await issued(await actorWith(app, ['OWNER']), body);
        expect(second.invitation.userId).toBe(first.invitation.userId);
        const old = await prisma.invitation.findUniqueOrThrow({
          where: { id: first.invitation.id },
        });
        expect(old).toMatchObject({ status: 'SUPERSEDED', revocationReason: 'expired_replaced' });
        expect((await complete(first.token)).status).toBe(400);
        expect((await complete(second.token)).status).toBe(200);
      } finally {
        clock.advance(-73 * HOUR);
      }
    });

    it('validates the request body', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const res = await invite(owner, { email: 'not-an-email', displayName: '', roles: [] });
      expect(res.status).toBe(400);
      expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
    });
  });

  describe('activating', () => {
    it('verify shows a masked email; complete sets the password, activates, grants; no session', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const body = await invitationBody(app, ['PAYROLL_STAFF']);
      const result = await issued(owner, body);

      const preview = await publicPost(app, '/activation/verify', { token: result.token }).expect(
        200,
      );
      const parsedPreview = activationPreviewResponseSchema.parse(preview.body);
      expect(parsedPreview.email).toMatch(/^i••••@example\.test$/);
      expect(preview.text).not.toContain(body.email);

      const res = await complete(result.token).expect(200);
      expect(res.body).toEqual({ activated: true, email: parsedPreview.email });
      expect(res.headers['set-cookie']).toBeUndefined();

      const user = await prisma.user.findUniqueOrThrow({
        where: { email: body.email },
        include: { roleGrants: { include: { role: true } }, passwordCredential: true },
      });
      expect(user).toMatchObject({ status: 'ACTIVE', credentialState: 'PASSWORD_SET' });
      expect(user.passwordCredential?.passwordHash).toMatch(/^\$argon2id\$/);
      expect(user.roleGrants).toHaveLength(1);
      expect(user.roleGrants[0]).toMatchObject({
        scopeType: 'ORGANIZATION',
        grantedById: owner.user.id,
        revokedAt: null,
      });
      expect(user.roleGrants[0]?.role.key).toBe('PAYROLL_STAFF');

      const invitation = await prisma.invitation.findUniqueOrThrow({
        where: { id: result.invitation.id },
      });
      expect(invitation.status).toBe('ACCEPTED');

      const grantAudit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.grant.created', subjectId: user.id },
      });
      expect(grantAudit.actorUserId).toBe(owner.user.id);
      expect(grantAudit.details).toMatchObject({
        viaInvitation: result.invitation.id,
        roleKey: 'PAYROLL_STAFF',
      });
      expect(
        await prisma.auditEvent.count({
          where: { action: 'identity.account.activated', subjectId: user.id, actorUserId: user.id },
        }),
      ).toBe(1);

      // The user signs in normally; Payroll Staff has no approval or administration capability.
      const session = await signIn(app, { email: body.email, password: NEW_PASSWORD });
      const access = await authed(app, {
        user: { ...session.body.user, password: NEW_PASSWORD },
        session,
      })
        .get('/access/me')
        .expect(200);
      const permissions: string[] = (
        access.body as { permissions: { key: string }[] }
      ).permissions.map((p) => p.key);
      expect(permissions.sort()).toEqual(
        ['compensation.propose', 'compensation.read', 'payroll.prepare', 'workforce.read'].sort(),
      );
      expect(permissions.some((k) => k.endsWith('.approve'))).toBe(false);

      // Single use.
      const reuse = await complete(result.token);
      expect(reuse.status).toBe(400);
      expect(problemDetailsSchema.parse(reuse.body).code).toBe('INVALID_TOKEN');
      expect((await publicPost(app, '/activation/verify', { token: result.token })).status).toBe(
        400,
      );
      expect(await persistedAnywhere(app, result.token)).toBe(false);
      expect(await persistedAnywhere(app, NEW_PASSWORD)).toBe(false);
      expect(logs.text()).not.toContain(result.token);
      expect(logs.text()).not.toContain(NEW_PASSWORD);
    });

    it('rejects a non-compliant password and leaves the invitation usable', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const body = await invitationBody(app, ['EMPLOYEE']);
      const result = await issued(owner, body);

      const weak = await complete(result.token, 'password1234');
      expect(weak.status).toBe(400);
      expect(problemDetailsSchema.parse(weak.body).errors?.[0]).toMatchObject({
        path: 'password',
        code: 'password_policy',
      });
      const tooShort = await complete(result.token, 'short');
      expect(tooShort.status).toBe(400);

      expect(
        (await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } })).status,
      ).toBe('PENDING');
      expect((await complete(result.token)).status).toBe(200);
    });

    it('answers unknown, malformed, expired, revoked and used tokens without distinguishing them', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const revoked = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      await authed(app, owner)
        .post(`/invitations/${revoked.invitation.id}/revoke`, { reason: 'Sent to wrong person' })
        .expect(200);
      const used = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      await complete(used.token).expect(200);
      const expiring = await issued(owner, await invitationBody(app, ['EMPLOYEE']));

      const unknown = 'A'.repeat(43);
      clock.advance(72 * HOUR);
      try {
        const answers = [];
        for (const token of [unknown, revoked.token, used.token, expiring.token]) {
          for (const path of ['/activation/verify', '/activation/complete']) {
            const body = path.endsWith('verify') ? { token } : { token, password: NEW_PASSWORD };
            const res = await publicPost(app, path, body);
            const problem = problemDetailsSchema.parse(res.body);
            answers.push({ status: res.status, code: problem.code, detail: problem.detail });
          }
        }
        expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
        expect(answers[0]?.status).toBe(400);
        expect(answers[0]?.code).toBe('INVALID_TOKEN');
      } finally {
        clock.advance(-72 * HOUR);
      }

      const malformed = await publicPost(app, '/activation/verify', { token: 'abc' });
      expect(malformed.status).toBe(400);
      expect(malformed.text).not.toContain('abc"');
    });

    it('is protected by the per-IP limit and the cross-site Origin check', async () => {
      const limited = await startApp(testConfig({ ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '3' }));
      try {
        const statuses = [];
        for (let i = 0; i < 4; i += 1) {
          statuses.push(
            (await publicPost(limited, '/activation/verify', { token: 'B'.repeat(43) })).status,
          );
        }
        expect(statuses).toEqual([400, 400, 400, 429]);
        const reset = await publicPost(limited, '/password-reset/verify', {
          token: 'B'.repeat(43),
        });
        expect(reset.status).toBe(429);
        expect(reset.headers['retry-after']).toMatch(/^\d+$/);
      } finally {
        await limited.close();
      }

      const crossSite = await publicPost(app, '/activation/complete', {
        token: 'C'.repeat(43),
        password: NEW_PASSWORD,
      }).set('origin', 'https://attacker.example');
      expect(crossSite.status).toBe(403);
    });
  });

  describe('re-authorisation at acceptance', () => {
    async function adminInvitation() {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const result = await issued(admin, await invitationBody(app, ['EMPLOYEE', 'ADMIN']));
      return { owner, admin, result };
    }

    async function expectRejected(invitationId: string, token: string, reason: string) {
      const res = await complete(token);
      expect(res.status).toBe(400);
      expect(problemDetailsSchema.parse(res.body).code).toBe('INVALID_TOKEN');
      const invitation = await prisma.invitation.findUniqueOrThrow({
        where: { id: invitationId },
        include: { user: { include: { passwordCredential: true, roleGrants: true } } },
      });
      expect(invitation).toMatchObject({ status: 'REVOKED', revocationReason: reason });
      expect(invitation.user).toMatchObject({ status: 'INVITED', credentialState: 'NONE' });
      expect(invitation.user.passwordCredential).toBeNull();
      expect(invitation.user.roleGrants).toEqual([]);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'identity.invitation.rejected',
            outcome: 'DENIED',
            subjectId: invitationId,
            details: { path: ['reason'], equals: reason },
          },
        }),
      ).toBe(1);
      // Consumed: a retry is refused the same way and nothing changes.
      expect((await complete(token)).status).toBe(400);
    }

    it('fails when the inviter was deactivated before acceptance', async () => {
      const { admin, result } = await adminInvitation();
      await prisma.user.update({ where: { id: admin.user.id }, data: { status: 'DEACTIVATED' } });
      await expectRejected(result.invitation.id, result.token, 'inviter_authority_lost');
    });

    it('fails when the inviter lost the role that allowed the invitation', async () => {
      const { owner, admin, result } = await adminInvitation();
      await prisma.userRoleGrant.updateMany({
        where: { userId: admin.user.id },
        data: { revokedAt: clock.now(), revokedById: owner.user.id, revocationReason: 'REVOKED' },
      });
      await expectRejected(result.invitation.id, result.token, 'inviter_authority_lost');
    });

    it('fails when the inviter can no longer delegate a role (role broadened beyond them)', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const custom = await prisma.role.create({
        data: {
          name: `Custom ${inviteeEmail()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'users.read' }] },
        },
      });
      const result = await issued(
        admin,
        await invitationBody(app, [{ roleId: custom.id, scopeType: 'ORGANIZATION' }]),
      );
      // The Owner later adds a permission the Admin does not hold.
      await prisma.rolePermission.create({
        data: { roleId: custom.id, permissionKey: 'audit.read' },
      });
      await expectRejected(result.invitation.id, result.token, 'inviter_authority_lost');
    });

    it('fails when an intended role was deactivated', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const custom = await prisma.role.create({
        data: {
          name: `Custom ${inviteeEmail()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'users.read' }] },
        },
      });
      const result = await issued(
        owner,
        await invitationBody(app, [{ roleId: custom.id, scopeType: 'ORGANIZATION' }]),
      );
      await prisma.role.update({ where: { id: custom.id }, data: { isActive: false } });
      await expectRejected(result.invitation.id, result.token, 'role_unavailable');
    });

    it('fails when the invited account was deactivated', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const result = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      await prisma.user.update({
        where: { id: result.invitation.userId },
        data: { status: 'DEACTIVATED' },
      });
      // Refused before any work: the link is simply no longer usable.
      expect((await complete(result.token)).status).toBe(400);
      expect(
        (await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } })).status,
      ).toBe('PENDING');
    });
  });

  describe('revoking and reissuing', () => {
    it('revokes a pending invitation; its link stops working', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const result = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      const res = await authed(app, owner)
        .post(`/invitations/${result.invitation.id}/revoke`, { reason: 'No longer joining' })
        .expect(200);
      expect(invitationSummarySchema.parse(res.body)).toMatchObject({ status: 'REVOKED' });
      expect((await complete(result.token)).status).toBe(400);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'identity.invitation.revoked',
            actorUserId: owner.user.id,
            reason: 'No longer joining',
          },
        }),
      ).toBe(1);
      // Not pending any more.
      expect(
        (
          await authed(app, owner).post(`/invitations/${result.invitation.id}/revoke`, {
            reason: 'Again',
          })
        ).status,
      ).toBe(404);
    });

    it('an Admin cannot revoke or reissue an invitation they could not have issued', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const result = await issued(owner, await invitationBody(app, ['OWNER']));
      expect(
        (
          await authed(app, admin).post(`/invitations/${result.invitation.id}/revoke`, {
            reason: 'Trying',
          })
        ).status,
      ).toBe(403);
      expect(
        (await authed(app, admin).post(`/invitations/${result.invitation.id}/reissue`)).status,
      ).toBe(403);
      expect(
        (await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } })).status,
      ).toBe('PENDING');
    });

    it('reissue replaces the token: the old link dies, the new one works', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const first = await issued(owner, await invitationBody(app, ['EMPLOYEE']));
      // No request body at all (as the web client sends it): accepted like `{}`.
      const res = await request(httpServer(app))
        .post(`/api/v1/invitations/${first.invitation.id}/reissue`)
        .set('cookie', owner.session.cookie)
        .set('x-csrf-token', owner.session.csrfToken)
        .expect(201);
      const second = invitationIssuedResponseSchema.parse(res.body);
      const secondToken = tokenFromLink(second.activationUrl);
      expect(secondToken).not.toBe(first.token);
      expect(second.invitation.userId).toBe(first.invitation.userId);
      expect(
        (await prisma.invitation.findUniqueOrThrow({ where: { id: first.invitation.id } })).status,
      ).toBe('SUPERSEDED');
      expect((await complete(first.token)).status).toBe(400);
      expect((await complete(secondToken)).status).toBe(200);
      // Accepted invitations cannot be reissued or revoked.
      expect(
        (await authed(app, owner).post(`/invitations/${second.invitation.id}/reissue`)).status,
      ).toBe(409);
    });

    it('unknown invitation IDs are 404', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const missing = '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d';
      expect((await authed(app, owner).post(`/invitations/${missing}/reissue`)).status).toBe(404);
      expect(
        (await authed(app, owner).post(`/invitations/${missing}/revoke`, { reason: 'x' })).status,
      ).toBe(404);
    });
  });

  describe('development mailbox delivery', () => {
    it('writes the message to an owner-only file and reports delivered without returning the link', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'iok-mailbox-'));
      const mailboxLogs = new LogCapture();
      const devApp = await startApp(
        testConfig({
          INVITATION_DELIVERY: 'dev-mailbox',
          DEV_MAILBOX_DIR: dir,
          LOG_LEVEL: 'debug',
        }),
        { logDestination: mailboxLogs },
      );
      try {
        const owner = await actorWith(devApp, ['OWNER']);
        const res = await authed(devApp, owner)
          .post('/invitations', await invitationBody(devApp, ['EMPLOYEE']))
          .expect(201);
        const parsed = invitationIssuedResponseSchema.parse(res.body);
        expect(parsed.delivery).toEqual({ channel: 'DEV_MAILBOX', delivered: true });
        expect(parsed.activationUrl).toBeUndefined();

        const files = await readdir(dir);
        expect(files).toHaveLength(1);
        const file = join(dir, files[0] ?? '');
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        const message = JSON.parse(await readFile(file, 'utf8')) as { url: string; to: string };
        expect(message.to).toBe(parsed.invitation.email);
        const token = tokenFromLink(message.url);
        expect(mailboxLogs.text()).not.toContain(token);
        expect(res.text).not.toContain(token);
        await publicPost(devApp, '/activation/complete', { token, password: NEW_PASSWORD }).expect(
          200,
        );
      } finally {
        await devApp.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('reports not delivered (and still no link) when the mailbox cannot be written', async () => {
      // A regular file where the directory should be: mkdir fails with ENOTDIR.
      const blocker = join(await mkdtemp(join(tmpdir(), 'iok-mailbox-')), 'not-a-directory');
      await writeFile(blocker, '');
      const devApp = await startApp(
        testConfig({
          INVITATION_DELIVERY: 'dev-mailbox',
          DEV_MAILBOX_DIR: join(blocker, 'mailbox'),
        }),
      );
      try {
        const owner = await actorWith(devApp, ['OWNER']);
        const res = await authed(devApp, owner)
          .post('/invitations', await invitationBody(devApp, ['EMPLOYEE']))
          .expect(201);
        const parsed = invitationIssuedResponseSchema.parse(res.body);
        expect(parsed.delivery).toEqual({ channel: 'DEV_MAILBOX', delivered: false });
        expect(parsed.activationUrl).toBeUndefined();
        expect(parsed.invitation.status).toBe('PENDING');
      } finally {
        await devApp.close();
        await rm(dirname(blocker), { recursive: true, force: true });
      }
    });
  });
});
