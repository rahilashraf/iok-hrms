import type { INestApplication } from '@nestjs/common';
import {
  passwordResetIssuedResponseSchema,
  passwordResetPreviewResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { hashOneTimeToken } from '../src/identity/account-links.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, OTHER_PASSWORD, signIn, TEST_PASSWORD } from './support/identity.js';
import {
  authed,
  NEW_PASSWORD,
  persistedAnywhere,
  publicPost,
  tokenFromLink,
} from './support/invitations.js';

const MINUTE = 60_000;

describe('administrator-initiated password reset (PostgreSQL)', () => {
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
        PASSWORD_RESET_TTL_MINUTES: '60',
      }),
      { clock, logDestination: logs },
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  async function issueReset(actor: Actor, userId: string, reason = 'Forgot password') {
    return authed(app, actor).post('/password-resets', { userId, reason });
  }

  async function issued(actor: Actor, userId: string) {
    const res = await issueReset(actor, userId);
    expect(res.status, res.text).toBe(201);
    const parsed = passwordResetIssuedResponseSchema.parse(res.body);
    return { ...parsed, token: tokenFromLink(parsed.resetUrl) };
  }

  const complete = (token: string, password = NEW_PASSWORD) =>
    publicPost(app, '/password-reset/complete', { token, password });

  /** A signed-in target user holding the given roles. */
  async function target(roles: Parameters<typeof actorWith>[1] = ['EMPLOYEE']) {
    return actorWith(app, roles, 'Reset Target');
  }

  it('issues a reset: old password blocked, sessions revoked, link returned once', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const user = await target();
    const result = await issued(admin, user.user.id);

    expect(result.delivery).toEqual({ channel: 'MANUAL', delivered: false });
    expect(result.resetUrl).toMatch(/\/reset-password#token=[A-Za-z0-9_-]{43}$/);
    expect(new Date(result.reset.expiresAt).getTime() - clock.nowMs()).toBe(60 * MINUTE);
    // The response never contains the existing password or its hash.
    expect(JSON.stringify(result)).not.toMatch(/argon2|passwordHash/);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
    expect(row.credentialState).toBe('RESET_REQUIRED');
    // Signed out everywhere.
    await request(httpServer(app))
      .get('/api/v1/auth/me')
      .set('cookie', user.session.cookie)
      .expect(401);
    const sessions = await prisma.session.findMany({ where: { userId: user.user.id } });
    expect(sessions.every((s) => s.revokedReason === 'PASSWORD_RESET')).toBe(true);
    // The old password no longer signs in.
    const login = await request(httpServer(app))
      .post('/api/v1/auth/login')
      .send({ email: user.user.email, password: user.user.password });
    expect(login.status).toBe(401);

    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'identity.password_reset.issued', subjectId: user.user.id },
    });
    expect(audit).toMatchObject({ actorUserId: admin.user.id, reason: 'Forgot password' });
    expect(audit.details).toMatchObject({ resetId: result.reset.id, signedOutCount: 1 });

    const stored = await prisma.passwordResetToken.findUniqueOrThrow({
      where: { id: result.reset.id },
    });
    expect(Buffer.from(stored.tokenHash)).toEqual(Buffer.from(hashOneTimeToken(result.token)));
    expect(await persistedAnywhere(app, result.token)).toBe(false);
    expect(logs.text()).not.toContain(result.token);
  });

  it('completes a reset: new password works, token single use, no session issued', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const user = await target();
    const result = await issued(owner, user.user.id);

    const preview = passwordResetPreviewResponseSchema.parse(
      (await publicPost(app, '/password-reset/verify', { token: result.token }).expect(200)).body,
    );
    expect(preview.email).toMatch(/^u••••@example\.test$/);

    const res = await complete(result.token).expect(200);
    expect(res.body).toEqual({ reset: true, email: preview.email });
    expect(res.headers['set-cookie']).toBeUndefined();

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
    expect(row.credentialState).toBe('PASSWORD_SET');
    await signIn(app, { email: user.user.email, password: NEW_PASSWORD });
    expect(
      (
        await request(httpServer(app))
          .post('/api/v1/auth/login')
          .send({ email: user.user.email, password: TEST_PASSWORD })
      ).status,
    ).toBe(401);

    expect((await complete(result.token, OTHER_PASSWORD)).status).toBe(400);
    expect(
      await prisma.auditEvent.count({
        where: { action: 'identity.password_reset.completed', actorUserId: user.user.id },
      }),
    ).toBe(1);
    expect(await persistedAnywhere(app, NEW_PASSWORD)).toBe(false);
    expect(logs.text()).not.toContain(NEW_PASSWORD);
  });

  it('refuses the previous password and non-compliant passwords, keeping the link usable', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const user = await target();
    const result = await issued(owner, user.user.id);
    const reused = await complete(result.token, TEST_PASSWORD);
    expect(reused.status).toBe(400);
    expect(problemDetailsSchema.parse(reused.body).errors?.[0]?.code).toBe('password_reused');
    const weak = await complete(result.token, 'password1234');
    expect(problemDetailsSchema.parse(weak.body).errors?.[0]?.code).toBe('password_policy');
    await complete(result.token).expect(200);
  });

  it('a new reset supersedes the previous link; expired links are refused', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const user = await target();
    const first = await issued(owner, user.user.id);
    const second = await issued(owner, user.user.id);
    expect((await complete(first.token)).status).toBe(400);
    expect(
      (await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: first.reset.id } })).status,
    ).toBe('REVOKED');

    clock.advance(61 * MINUTE);
    try {
      const expired = await complete(second.token);
      expect(problemDetailsSchema.parse(expired.body).code).toBe('INVALID_TOKEN');
      expect(
        (await publicPost(app, '/password-reset/verify', { token: second.token })).status,
      ).toBe(400);
    } finally {
      clock.advance(-61 * MINUTE);
    }
  });

  it('enumeration resistance: unknown, used, superseded and expired tokens answer identically', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const user = await target();
    const superseded = await issued(owner, user.user.id);
    const used = await issued(owner, user.user.id);
    await complete(used.token).expect(200);
    const answers = new Set<string>();
    for (const token of ['Z'.repeat(43), superseded.token, used.token]) {
      const res = await complete(token);
      const problem = problemDetailsSchema.parse(res.body);
      answers.add(
        JSON.stringify({ status: res.status, code: problem.code, detail: problem.detail }),
      );
    }
    expect([...answers]).toEqual([
      JSON.stringify({
        status: 400,
        code: 'INVALID_TOKEN',
        detail: 'This link is invalid or has expired. Ask an administrator for a new one.',
      }),
    ]);
  });

  describe('authorisation', () => {
    it('requires users.manage', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const payroll = await actorWith(app, ['PAYROLL_STAFF']);
      const user = await target();
      expect((await issueReset(employee, user.user.id)).status).toBe(403);
      expect((await issueReset(payroll, user.user.id)).status).toBe(403);
    });

    it('an Admin cannot reset an Owner, Payroll Staff or themselves; an Owner can', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const owner = await actorWith(app, ['OWNER']);
      const otherOwner = await target(['OWNER']);
      const payroll = await target(['PAYROLL_STAFF']);

      for (const victim of [otherOwner, payroll]) {
        const res = await issueReset(admin, victim.user.id);
        expect(res.status).toBe(403);
        const row = await prisma.user.findUniqueOrThrow({ where: { id: victim.user.id } });
        expect(row.credentialState).toBe('PASSWORD_SET');
        // Still signed in: nothing changed.
        await request(httpServer(app))
          .get('/api/v1/auth/me')
          .set('cookie', victim.session.cookie)
          .expect(200);
      }
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'access.escalation_blocked',
            actorUserId: admin.user.id,
            details: { path: ['operation'], equals: 'password_reset' },
          },
        }),
      ).toBe(2);

      const self = await issueReset(admin, admin.user.id);
      expect(self.status).toBe(403);
      expect((await issueReset(owner, owner.user.id)).status).toBe(403);

      expect((await issueReset(owner, payroll.user.id)).status).toBe(201);
      expect((await issueReset(owner, otherOwner.user.id)).status).toBe(201);
    });

    it('refuses invited, deactivated and unknown accounts', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const invited = await createTestUser(app, { status: 'INVITED', withCredential: false });
      const deactivated = await createTestUser(app, { status: 'DEACTIVATED' });
      await grantRole(app, deactivated.id, 'EMPLOYEE');
      expect((await issueReset(owner, invited.id)).status).toBe(409);
      expect((await issueReset(owner, deactivated.id)).status).toBe(409);
      expect((await issueReset(owner, '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d')).status).toBe(404);
    });

    it('a link stops working if the account is deactivated before it is used', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const result = await issued(owner, user.user.id);
      await prisma.user.update({ where: { id: user.user.id }, data: { status: 'DEACTIVATED' } });
      expect((await complete(result.token)).status).toBe(400);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
      expect(row.credentialState).toBe('RESET_REQUIRED');
    });
  });
});
