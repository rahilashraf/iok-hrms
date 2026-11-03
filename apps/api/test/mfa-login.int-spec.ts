import type { INestApplication } from '@nestjs/common';
import {
  authSessionResponseSchema,
  challengeEnrollmentConfirmedResponseSchema,
  mfaChallengeResponseSchema,
  mfaEnrollmentSetupSchema,
  mfaStatusResponseSchema,
  problemDetailsSchema,
  recoveryCodesResponseSchema,
  type SystemRoleKey,
  userDetailSchema,
} from '@iok/contracts';
import { Secret } from 'otpauth';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { totpAt } from '../src/auth/mfa/totp.js';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { actorWith, grantRole } from './support/access.js';
import {
  authenticators,
  createTestUser,
  nextCode,
  sessionCookieFrom,
  signIn,
  type TestUser,
} from './support/identity.js';
import { authed, persistedAnywhere } from './support/invitations.js';

const STEP = 30_000;

describe('MFA sign-in, enrollment and recovery (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const clock = new ManualClock();
  const logs = new LogCapture();

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOG_LEVEL: 'debug',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
      { clock, logDestination: logs },
    );
    prisma = app.get(PrismaService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clock.advance(STEP); // a fresh TOTP step for every test
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => httpServer(app);
  const post = (path: string, body: object) => request(server()).post(`/api/v1${path}`).send(body);
  const login = (user: Pick<TestUser, 'email' | 'password'>) =>
    post('/auth/login', { email: user.email, password: user.password });

  async function challengeFor(user: TestUser, purpose: 'VERIFY' | 'ENROLL') {
    const res = await login(user);
    expect(res.status, res.text).toBe(202);
    expect(res.headers['set-cookie']).toBeUndefined();
    const { mfaChallenge } = mfaChallengeResponseSchema.parse(res.body);
    expect(mfaChallenge.purpose).toBe(purpose);
    return mfaChallenge.token;
  }

  async function userWith(roles: SystemRoleKey[]): Promise<TestUser> {
    const user = await createTestUser(app, { displayName: 'MFA Person' });
    for (const role of roles) await grantRole(app, user.id, role);
    return user;
  }

  /** Enroll through the sign-in ENROLL challenge; returns the session and authenticator. */
  async function enrollAtSignIn(user: TestUser) {
    const token = await challengeFor(user, 'ENROLL');
    const setup = mfaEnrollmentSetupSchema.parse(
      (await post('/auth/mfa/challenge/enrollment', { challengeToken: token }).expect(200)).body,
    );
    const secret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);
    const res = await post('/auth/mfa/challenge/enrollment/confirm', {
      challengeToken: token,
      code: totpAt(secret, clock.nowMs()),
    });
    expect(res.status, res.text).toBe(200);
    const body = challengeEnrollmentConfirmedResponseSchema.parse(res.body);
    authenticators.set(user.email.toLowerCase(), {
      secret,
      lastStep: Math.floor(clock.nowMs() / STEP),
      recoveryCodes: [...body.recoveryCodes],
    });
    return { token, setup, secret, body, cookie: sessionCookieFrom(res).pair };
  }

  describe('policy', () => {
    it.each([['OWNER'], ['ADMIN'], ['PAYROLL_STAFF']] as SystemRoleKey[][])(
      '%s must enrol at first sign-in: no session from the password alone',
      async (role) => {
        const user = await userWith([role]);
        await challengeFor(user, 'ENROLL');
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      },
    );

    it('Employee-only accounts sign in with a password; MFA is optional', async () => {
      const user = await userWith(['EMPLOYEE']);
      const res = await login(user).expect(200);
      expect(authSessionResponseSchema.parse(res.body).mfa).toEqual({
        required: false,
        enrolled: false,
        verified: false,
      });
    });

    it('an extra Employee role never lowers the requirement; custom org-wide roles require MFA', async () => {
      await challengeFor(await userWith(['EMPLOYEE', 'ADMIN']), 'ENROLL');
      const role = await prisma.role.create({
        data: {
          name: `Org reader ${Date.now()}-${Math.random()}`,
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
          permissions: { create: [{ permissionKey: 'users.read' }] },
        },
      });
      const custom = await userWith(['EMPLOYEE']);
      await grantRole(app, custom.id, { id: role.id }, 'ORGANIZATION');
      await challengeFor(custom, 'ENROLL');
    });
  });

  describe('enrollment at first sign-in', () => {
    it('an ENROLL challenge permits only enrollment; confirmation issues the session and codes', async () => {
      const user = await userWith(['ADMIN']);
      const token = await challengeFor(user, 'ENROLL');
      // It is not a session and cannot verify or recover.
      await request(server())
        .get('/api/v1/auth/me')
        .set('cookie', `iok_session=${token}`)
        .expect(401);
      const asVerify = await post('/auth/mfa/challenge/verify', {
        challengeToken: token,
        code: '000000',
      });
      expect(problemDetailsSchema.parse(asVerify.body).code).toBe('MFA_CHALLENGE_INVALID');

      const setupRes = await post('/auth/mfa/challenge/enrollment', {
        challengeToken: token,
      }).expect(200);
      expect(setupRes.headers['cache-control']).toContain('no-store');
      const setup = mfaEnrollmentSetupSchema.parse(setupRes.body);
      expect(setup).toMatchObject({ algorithm: 'SHA1', digits: 6, period: 30 });
      expect(setup.otpauthUri).toContain(`secret=${setup.secret}`);
      const secret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);

      // A second start replaces the first secret (one pending enrollment at most).
      const again = mfaEnrollmentSetupSchema.parse(
        (await post('/auth/mfa/challenge/enrollment', { challengeToken: token }).expect(200)).body,
      );
      expect(again.secret).not.toBe(setup.secret);
      expect(
        await prisma.totpCredential.count({ where: { userId: user.id, status: 'PENDING' } }),
      ).toBe(1);
      const stale = await post('/auth/mfa/challenge/enrollment/confirm', {
        challengeToken: token,
        code: totpAt(secret, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(stale.body).code).toBe('MFA_CODE_INVALID');

      const fresh = new Uint8Array(Secret.fromBase32(again.secret).buffer);
      const res = await post('/auth/mfa/challenge/enrollment/confirm', {
        challengeToken: token,
        code: totpAt(fresh, clock.nowMs()),
      }).expect(200);
      expect(res.headers['cache-control']).toContain('no-store');
      const body = challengeEnrollmentConfirmedResponseSchema.parse(res.body);
      expect(body.recoveryCodes).toHaveLength(10);
      expect(body.mfa).toEqual({ required: true, enrolled: true, verified: true });
      const { pair } = sessionCookieFrom(res);
      // The new session can act as an Admin.
      await request(server()).get('/api/v1/users').set('cookie', pair).expect(200);

      // Single use.
      const replay = await post('/auth/mfa/challenge/enrollment/confirm', {
        challengeToken: token,
        code: totpAt(fresh, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(replay.body).code).toBe('MFA_CHALLENGE_INVALID');
      expect(
        await prisma.auditEvent.count({
          where: { action: 'auth.mfa.enrollment_confirmed', subjectId: user.id },
        }),
      ).toBe(1);
    });

    it('the enrollment expires with its challenge', async () => {
      const user = await userWith(['OWNER']);
      const token = await challengeFor(user, 'ENROLL');
      const setup = mfaEnrollmentSetupSchema.parse(
        (await post('/auth/mfa/challenge/enrollment', { challengeToken: token })).body,
      );
      clock.advance(10 * 60_000 + 1);
      const secret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);
      const res = await post('/auth/mfa/challenge/enrollment/confirm', {
        challengeToken: token,
        code: totpAt(secret, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(res.body).code).toBe('MFA_CHALLENGE_INVALID');
      expect(
        await prisma.totpCredential.count({ where: { userId: user.id, status: 'ACTIVE' } }),
      ).toBe(0);
    });
  });

  describe('verification at sign-in', () => {
    it('requires the code; rejects replay of an accepted time step; recovery codes work once', async () => {
      const user = await userWith(['OWNER']);
      const { secret, body } = await enrollAtSignIn(user);
      // The step used for enrollment cannot be used again.
      const sameStep = await post('/auth/mfa/challenge/verify', {
        challengeToken: await challengeFor(user, 'VERIFY'),
        code: totpAt(secret, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(sameStep.body).code).toBe('MFA_CODE_INVALID');

      clock.advance(STEP);
      const code = totpAt(secret, clock.nowMs());
      const token = await challengeFor(user, 'VERIFY');
      const ok = await post('/auth/mfa/challenge/verify', { challengeToken: token, code }).expect(
        200,
      );
      expect(authSessionResponseSchema.parse(ok.body).mfa.verified).toBe(true);
      // Same code on a new challenge: replay.
      const replay = await post('/auth/mfa/challenge/verify', {
        challengeToken: await challengeFor(user, 'VERIFY'),
        code,
      });
      expect(problemDetailsSchema.parse(replay.body).code).toBe('MFA_CODE_INVALID');

      const recoveryCode = body.recoveryCodes[0] ?? '';
      const recovered = await post('/auth/mfa/challenge/recover', {
        challengeToken: await challengeFor(user, 'VERIFY'),
        recoveryCode: recoveryCode.toLowerCase().replace(/-/g, ' '),
      });
      expect(recovered.status).toBe(200);
      const reused = await post('/auth/mfa/challenge/recover', {
        challengeToken: await challengeFor(user, 'VERIFY'),
        recoveryCode,
      });
      expect(problemDetailsSchema.parse(reused.body).code).toBe('MFA_CODE_INVALID');
      const status = mfaStatusResponseSchema.parse(
        (
          await request(server())
            .get('/api/v1/auth/mfa')
            .set('cookie', sessionCookieFrom(recovered).pair)
        ).body,
      );
      expect(status.recoveryCodesRemaining).toBe(9);
    });

    it('the per-challenge attempt limit holds on its own (lockout threshold out of the way)', async () => {
      const lenient = await startApp(
        testConfig({
          LOGIN_LOCKOUT_THRESHOLD: '20',
          LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
          LOGIN_RATE_LIMIT_PER_IP: '10000',
          MFA_CHALLENGE_MAX_ATTEMPTS: '3',
        }),
        { clock },
      );
      try {
        const user = await userWith(['ADMIN']);
        const { secret } = await enrollAtSignIn(user);
        clock.advance(STEP);
        const res = await request(httpServer(lenient))
          .post('/api/v1/auth/login')
          .send({ email: user.email, password: user.password });
        const { token, attemptsAllowed } = mfaChallengeResponseSchema.parse(res.body).mfaChallenge;
        expect(attemptsAllowed).toBe(3);
        const verify = (code: string) =>
          request(httpServer(lenient))
            .post('/api/v1/auth/mfa/challenge/verify')
            .send({ challengeToken: token, code });
        const wrong = totpAt(secret, clock.nowMs() + 10 * STEP);
        const answers = [];
        for (let i = 0; i < 3; i += 1)
          answers.push(problemDetailsSchema.parse((await verify(wrong)).body));
        expect(answers.map((a) => a.code)).toEqual([
          'MFA_CODE_INVALID',
          'MFA_CODE_INVALID',
          'MFA_CHALLENGE_INVALID',
        ]);
        expect(answers[0]?.detail).toContain('Attempts remaining for this sign-in: 2');
        const right = await verify(totpAt(secret, clock.nowMs()));
        expect(problemDetailsSchema.parse(right.body).code).toBe('MFA_CHALLENGE_INVALID');
        const row = await prisma.mfaChallenge.findFirstOrThrow({
          where: { userId: user.id, revocationReason: 'attempts_exhausted' },
        });
        expect(row.attempts).toBe(3);
      } finally {
        await lenient.close();
      }
    });

    it('expired challenges are refused', async () => {
      const user = await userWith(['ADMIN']);
      const { secret } = await enrollAtSignIn(user);
      const token = await challengeFor(user, 'VERIFY');
      clock.advance(5 * 60_000 + 1);
      const res = await post('/auth/mfa/challenge/verify', {
        challengeToken: token,
        code: totpAt(secret, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(res.body).code).toBe('MFA_CHALLENGE_INVALID');
    });

    it('brute force: attempts per challenge are limited, and failures feed the progressive lockout', async () => {
      const user = await userWith(['ADMIN']);
      const { secret } = await enrollAtSignIn(user);
      clock.advance(STEP);
      const token = await challengeFor(user, 'VERIFY');
      const wrong = totpAt(secret, clock.nowMs() + 10 * STEP);
      const codes: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = await post('/auth/mfa/challenge/verify', {
          challengeToken: token,
          code: wrong,
        });
        codes.push(problemDetailsSchema.parse(res.body).code);
      }
      // Five attempts per challenge: the fifth wrong code exhausts it.
      expect(codes).toEqual([
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CHALLENGE_INVALID',
      ]);
      // Exhausted: even the right code is refused now.
      const right = await post('/auth/mfa/challenge/verify', {
        challengeToken: token,
        code: totpAt(secret, clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(right.body).code).toBe('MFA_CHALLENGE_INVALID');
      // The failures were counted on the account (they share the progressive lockout with
      // password guesses): the next password attempt is refused while locked.
      const locked = await login(user);
      expect(locked.status).toBe(401);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row.lockedUntil).not.toBeNull();
      // Temporary, and never permanent for MFA accounts: once the (doubled) lockout has
      // passed, the right password and code complete sign-in, and the counter resets.
      clock.advance(121_000);
      await signIn(app, user);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).failedLoginCount,
      ).toBe(0);
    });
  });

  describe('role changes', () => {
    it('a role granted to a password-only session cannot be used until MFA is completed', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const employee = await actorWith(app, ['EMPLOYEE']);
      await authed(app, employee).get('/auth/sessions').expect(200);

      await authed(app, owner)
        .post('/access/grants', {
          userId: employee.user.id,
          roleId: (await prisma.role.findUniqueOrThrow({ where: { key: 'ADMIN' } })).id,
          scopeType: 'ORGANIZATION',
        })
        .expect(201);

      // Every route but the allow-list now answers MFA_REQUIRED, including the new role's.
      for (const path of ['/users', '/auth/sessions', '/access/me']) {
        const res = await authed(app, employee).get(path);
        expect(res.status).toBe(403);
        expect(problemDetailsSchema.parse(res.body).code).toBe('MFA_REQUIRED');
      }
      const me = authSessionResponseSchema.parse(
        (await authed(app, employee).get('/auth/me').expect(200)).body,
      );
      expect(me.mfa).toEqual({ required: true, enrolled: false, verified: false });
      expect(
        await prisma.auditEvent.count({
          where: { action: 'auth.mfa.step_up_required', actorUserId: employee.user.id },
        }),
      ).toBe(1);
      // Signing in again demands enrollment.
      await challengeFor(employee.user, 'ENROLL');
    });

    it('losing the last privileged role leaves MFA on (enrolled); it can then be turned off', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const grant = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: admin.user.id, revokedAt: null },
      });
      // While required by roles, MFA cannot be turned off.
      clock.advance(STEP);
      const refused = await authed(app, admin).post('/auth/mfa/disable', {
        currentPassword: admin.user.password,
        code: nextCode(app, admin.user.email),
      });
      expect(refused.status).toBe(409);

      await authed(app, owner)
        .post(`/access/grants/${grant.id}/revoke`, { reason: 'Role change' })
        .expect(200);
      await challengeFor(admin.user, 'VERIFY'); // still enrolled → still verified at sign-in
      clock.advance(STEP);
      await authed(app, admin)
        .post('/auth/mfa/disable', {
          currentPassword: admin.user.password,
          code: nextCode(app, admin.user.email),
        })
        .expect(204);
      await login(admin.user).expect(200);
      expect(
        await prisma.totpCredential.count({
          where: { userId: admin.user.id, status: 'REVOKED', secretCiphertext: null },
        }),
      ).toBeGreaterThanOrEqual(1);
    });
  });

  describe('self-service management', () => {
    it('an employee enrols voluntarily (password required); other password-only sessions then need MFA', async () => {
      const employee = await actorWith(app, ['EMPLOYEE']);
      const other = await signIn(app, employee.user);
      const wrongPassword = await authed(app, employee).post('/auth/mfa/enrollment', {
        currentPassword: 'not-the-password',
      });
      expect(wrongPassword.status).toBe(400);

      const setup = mfaEnrollmentSetupSchema.parse(
        (
          await authed(app, employee)
            .post('/auth/mfa/enrollment', { currentPassword: employee.user.password })
            .expect(200)
        ).body,
      );
      const secret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);
      const confirmed = recoveryCodesResponseSchema.parse(
        (
          await authed(app, employee)
            .post('/auth/mfa/enrollment/confirm', { code: totpAt(secret, clock.nowMs()) })
            .expect(200)
        ).body,
      );
      expect(confirmed.recoveryCodes).toHaveLength(10);
      // This session proved the factor; the other one did not.
      await authed(app, employee).get('/auth/sessions').expect(200);
      const blocked = await request(server())
        .get('/api/v1/auth/sessions')
        .set('cookie', other.cookie);
      expect(problemDetailsSchema.parse(blocked.body).code).toBe('MFA_REQUIRED');
      await challengeFor(employee.user, 'VERIFY');
      authenticators.set(employee.user.email.toLowerCase(), {
        secret,
        lastStep: Math.floor(clock.nowMs() / STEP),
        recoveryCodes: confirmed.recoveryCodes,
      });

      // Regenerating codes needs a current code and invalidates the old set.
      clock.advance(STEP);
      const regenerated = recoveryCodesResponseSchema.parse(
        (
          await authed(app, employee)
            .post('/auth/mfa/recovery-codes', { code: nextCode(app, employee.user.email) })
            .expect(200)
        ).body,
      );
      expect(regenerated.recoveryCodes).not.toContain(confirmed.recoveryCodes[0]);
      const old = await post('/auth/mfa/challenge/recover', {
        challengeToken: await challengeFor(employee.user, 'VERIFY'),
        recoveryCode: confirmed.recoveryCodes[0],
      });
      expect(problemDetailsSchema.parse(old.body).code).toBe('MFA_CODE_INVALID');

      // Replacing the authenticator needs the current one.
      clock.advance(STEP);
      const noCode = await authed(app, employee).post('/auth/mfa/enrollment', {
        currentPassword: employee.user.password,
      });
      expect(problemDetailsSchema.parse(noCode.body).code).toBe('MFA_CODE_INVALID');
    });

    it('a session-started enrollment expires; management operations are rate limited', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      clock.advance(STEP);
      const pendingSetup = mfaEnrollmentSetupSchema.parse(
        (
          await authed(app, admin)
            .post('/auth/mfa/enrollment', {
              currentPassword: admin.user.password,
              code: nextCode(app, admin.user.email),
            })
            .expect(200)
        ).body,
      );
      clock.advance(10 * 60_000 + 1);
      const late = await authed(app, admin).post('/auth/mfa/enrollment/confirm', {
        code: totpAt(new Uint8Array(Secret.fromBase32(pendingSetup.secret).buffer), clock.nowMs()),
      });
      expect(problemDetailsSchema.parse(late.body).code).toBe('MFA_CODE_INVALID');
      // The original authenticator is still the active one.
      expect(
        await prisma.totpCredential.count({ where: { userId: admin.user.id, status: 'ACTIVE' } }),
      ).toBe(1);
      const statuses = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push(
          (await authed(app, admin).post('/auth/mfa/recovery-codes', { code: '000000' })).status,
        );
      }
      expect(statuses).toEqual([401, 401, 401, 429]);
    });
  });

  describe('administrative recovery', () => {
    it('an Owner resets an Admin’s MFA: everything revoked, new enrollment required at sign-in', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      const res = await authed(app, owner)
        .post(`/users/${admin.user.id}/mfa/reset`, {
          reason: 'Lost phone, identity verified in person',
        })
        .expect(200);
      expect(res.body).toEqual({ userId: admin.user.id, enrollmentRequired: true, signedOut: 1 });
      await request(server())
        .get('/api/v1/auth/me')
        .set('cookie', admin.session.cookie)
        .expect(401);
      expect(
        await prisma.recoveryCode.count({
          where: { userId: admin.user.id, usedAt: null, revokedAt: null },
        }),
      ).toBe(0);
      await challengeFor(admin.user, 'ENROLL');
      const detail = userDetailSchema.parse(
        (await authed(app, owner).get(`/users/${admin.user.id}`).expect(200)).body,
      );
      expect(detail.mfa).toMatchObject({
        enrolled: false,
        required: true,
        recoveryCodesRemaining: 0,
      });
      expect(
        await prisma.auditEvent.count({
          where: { action: 'identity.mfa.reset', subjectId: admin.user.id },
        }),
      ).toBe(1);
    });

    it('refuses Admins on Owners/Payroll Staff, self-resets, the unauthorised, and one person doing password and MFA', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      for (const roles of [['OWNER'], ['PAYROLL_STAFF']] as SystemRoleKey[][]) {
        const victim = await actorWith(app, roles);
        expect(
          (await authed(app, admin).post(`/users/${victim.user.id}/mfa/reset`, { reason: 'x' }))
            .status,
        ).toBe(403);
      }
      expect(
        (await authed(app, admin).post(`/users/${admin.user.id}/mfa/reset`, { reason: 'x' }))
          .status,
      ).toBe(403);
      const payroll = await actorWith(app, ['PAYROLL_STAFF']);
      expect(
        (await authed(app, payroll).post(`/users/${admin.user.id}/mfa/reset`, { reason: 'x' }))
          .status,
      ).toBe(403);

      // Separation of duties.
      const owner = await actorWith(app, ['OWNER']);
      const other = await actorWith(app, ['OWNER']);
      const target = await actorWith(app, ['ADMIN']);
      await authed(app, owner)
        .post('/password-resets', { userId: target.user.id, reason: 'Forgot password' })
        .expect(201);
      const both = await authed(app, owner).post(`/users/${target.user.id}/mfa/reset`, {
        reason: 'Lost phone',
      });
      expect(both.status).toBe(403);
      await authed(app, other)
        .post(`/users/${target.user.id}/mfa/reset`, { reason: 'Lost phone' })
        .expect(200);
      // …and the other way round.
      const target2 = await actorWith(app, ['ADMIN']);
      await authed(app, owner)
        .post(`/users/${target2.user.id}/mfa/reset`, { reason: 'Lost phone' })
        .expect(200);
      expect(
        (
          await authed(app, owner).post('/password-resets', {
            userId: target2.user.id,
            reason: 'x',
          })
        ).status,
      ).toBe(403);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'access.escalation_blocked',
            actorUserId: owner.user.id,
            details: { path: ['reason'], equals: 'separation_of_duties' },
          },
        }),
      ).toBe(2);
    });

    it('a password reset keeps MFA: after the reset the account still needs its second factor', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const admin = await actorWith(app, ['ADMIN']);
      expect(
        (await authed(app, owner).post('/password-resets', { userId: admin.user.id, reason: 'x' }))
          .status,
      ).toBe(201);
      expect(
        await prisma.totpCredential.count({ where: { userId: admin.user.id, status: 'ACTIVE' } }),
      ).toBe(1);
    });
  });

  describe('integrity and secrecy', () => {
    it('secrets, codes, links and challenge tokens appear nowhere in the database, audit or logs', async () => {
      const user = await userWith(['PAYROLL_STAFF']);
      const { token, setup, body } = await enrollAtSignIn(user);
      const credential = await prisma.totpCredential.findFirstOrThrow({
        where: { userId: user.id, status: 'ACTIVE' },
      });
      const secretBytes = Buffer.from(Secret.fromBase32(setup.secret).buffer);
      expect(Buffer.from(credential.secretCiphertext ?? []).includes(secretBytes)).toBe(false);
      for (const value of [setup.secret, setup.otpauthUri, token, ...body.recoveryCodes]) {
        expect(await persistedAnywhere(app, value)).toBe(false);
        expect(logs.text()).not.toContain(value);
      }
      const audit = await prisma.auditEvent.findMany({ where: { subjectId: user.id } });
      expect(JSON.stringify(audit)).not.toMatch(/otpauth|secret/i);
    });

    it('a ciphertext copied to another account does not decrypt (bound to account and row)', async () => {
      const victim = await userWith(['ADMIN']);
      const attacker = await userWith(['ADMIN']);
      const { secret: victimSecret } = await enrollAtSignIn(victim);
      await enrollAtSignIn(attacker);
      const source = await prisma.totpCredential.findFirstOrThrow({
        where: { userId: victim.id, status: 'ACTIVE' },
      });
      // Simulated database tampering: the attacker's row now holds the victim's ciphertext.
      await prisma.totpCredential.updateMany({
        where: { userId: attacker.id, status: 'ACTIVE' },
        data: { secretCiphertext: source.secretCiphertext, keyId: source.keyId },
      });
      clock.advance(STEP);
      const res = await post('/auth/mfa/challenge/verify', {
        challengeToken: await challengeFor(attacker, 'VERIFY'),
        code: totpAt(victimSecret, clock.nowMs()),
      });
      expect(res.status).toBe(500);
      expect(
        await prisma.session.count({
          where: { userId: attacker.id, mfaVerifiedAt: { not: null }, revokedAt: null },
        }),
      ).toBe(1);
    });

    it('enrollment confirmation is atomic: an audit failure activates nothing and issues no session', async () => {
      const user = await userWith(['ADMIN']);
      const token = await challengeFor(user, 'ENROLL');
      const setup = mfaEnrollmentSetupSchema.parse(
        (await post('/auth/mfa/challenge/enrollment', { challengeToken: token })).body,
      );
      const audit = app.get(AuditService);
      const original = audit.record.bind(audit);
      vi.spyOn(audit, 'record').mockImplementation(async (event, tx) => {
        if (event.action === 'auth.mfa.enrollment_confirmed')
          throw new Error('simulated audit failure');
        return original(event, tx);
      });
      const res = await post('/auth/mfa/challenge/enrollment/confirm', {
        challengeToken: token,
        code: totpAt(new Uint8Array(Secret.fromBase32(setup.secret).buffer), clock.nowMs()),
      });
      expect(res.status).toBe(500);
      expect(
        await prisma.totpCredential.count({ where: { userId: user.id, status: 'ACTIVE' } }),
      ).toBe(0);
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      expect(await prisma.recoveryCode.count({ where: { userId: user.id } })).toBe(0);
    });

    it('a different encryption key cannot use stored secrets (fails closed); rotation re-encrypts on use', async () => {
      const user = await userWith(['ADMIN']);
      const { secret } = await enrollAtSignIn(user);
      const before = await prisma.totpCredential.findFirstOrThrow({
        where: { userId: user.id, status: 'ACTIVE' },
      });
      const otherKey = Buffer.from(
        Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256),
      ).toString('base64');
      const wrongKeyApp = await startApp(testConfig({ MFA_ENCRYPTION_KEY: otherKey }), { clock });
      try {
        const res = await request(httpServer(wrongKeyApp))
          .post('/api/v1/auth/login')
          .send({ email: user.email, password: user.password });
        const token = mfaChallengeResponseSchema.parse(res.body).mfaChallenge.token;
        clock.advance(STEP);
        const verify = await request(httpServer(wrongKeyApp))
          .post('/api/v1/auth/mfa/challenge/verify')
          .send({ challengeToken: token, code: totpAt(secret, clock.nowMs()) });
        expect(verify.status).toBe(500);
        expect(verify.text).not.toMatch(/key|cipher/i);
      } finally {
        await wrongKeyApp.close();
      }
      // Rotation: new key first, old key retired-but-accepted.
      const oldKey = testConfig().mfa.encryptionKeys[0]?.toString('base64') ?? '';
      const rotatedApp = await startApp(
        testConfig({ MFA_ENCRYPTION_KEY: otherKey, MFA_ENCRYPTION_PREVIOUS_KEYS: oldKey }),
        { clock },
      );
      try {
        const res = await request(httpServer(rotatedApp))
          .post('/api/v1/auth/login')
          .send({ email: user.email, password: user.password });
        const token = mfaChallengeResponseSchema.parse(res.body).mfaChallenge.token;
        clock.advance(STEP);
        await request(httpServer(rotatedApp))
          .post('/api/v1/auth/mfa/challenge/verify')
          .send({ challengeToken: token, code: totpAt(secret, clock.nowMs()) })
          .expect(200);
      } finally {
        await rotatedApp.close();
      }
      const after = await prisma.totpCredential.findFirstOrThrow({
        where: { userId: user.id, status: 'ACTIVE' },
      });
      expect(after.keyId).not.toBe(before.keyId);
    });
  });
});
