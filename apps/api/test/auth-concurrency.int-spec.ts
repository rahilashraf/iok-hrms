import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../src/auth/password/password-hasher.js';
import { SessionService } from '../src/auth/session/session.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import {
  createTestUser,
  OTHER_PASSWORD,
  type SignedIn,
  signIn,
  type TestUser,
  WRONG_PASSWORD,
} from './support/identity.js';

/**
 * Deterministic concurrency tests. Instead of sleeping and hoping for an interleaving, each
 * test wraps the step after which the race window opens (the session read, the password
 * verification, the session issue) and commits a conflicting change at exactly that point,
 * using the real implementation for everything else.
 */
describe('authentication concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sessions: SessionService;
  let hasher: PasswordHasher;
  const clock = new ManualClock();

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
    sessions = app.get(SessionService);
    hasher = app.get(PasswordHasher);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => httpServer(app);
  const me = (cookie: string) => request(server()).get('/api/v1/auth/me').set('cookie', cookie);
  const csrfPost = (path: string, session: SignedIn, body?: object) =>
    request(server())
      .post(path)
      .set('cookie', session.cookie)
      .set('x-csrf-token', session.csrfToken)
      .send(body);
  const login = (user: Pick<TestUser, 'email' | 'password'>) =>
    request(server())
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: user.password });

  type LoadSession = (hash: Uint8Array) => Promise<unknown>;

  /** Run `between` after the session-validation read has completed, then continue. */
  function afterSessionRead(between: () => Promise<unknown>): void {
    const target = sessions as unknown as { loadSession: LoadSession };
    const original = target.loadSession.bind(sessions);
    vi.spyOn(target, 'loadSession').mockImplementationOnce(async (hash) => {
      const result = await original(hash);
      await between();
      return result;
    });
  }

  /** Run `between` after the sign-in password verification has completed, then continue. */
  function afterPasswordVerified(between: () => Promise<unknown>): void {
    const original = hasher.verify.bind(hasher);
    vi.spyOn(hasher, 'verify').mockImplementationOnce(async (hash, password) => {
      const result = await original(hash, password);
      await between();
      return result;
    });
  }

  async function sessionRow(id: string) {
    return prisma.session.findUniqueOrThrow({ where: { id } });
  }

  describe('session validation vs concurrent revocation', () => {
    // Every case below takes the activity-write path (touch interval elapsed).
    const ACTIVITY_DUE = 61_000;

    it.each([
      [
        'logout of the same session',
        (s: SignedIn) => csrfPost('/api/v1/auth/logout', s).expect(204),
        'LOGOUT',
      ],
      [
        'revocation from another device',
        async (s: SignedIn, other: SignedIn) =>
          request(server())
            .delete(`/api/v1/auth/sessions/${s.body.session.id}`)
            .set('cookie', other.cookie)
            .set('x-csrf-token', other.csrfToken)
            .expect(204),
        'USER_REVOKED',
      ],
      [
        'password change on another device',
        async (_s: SignedIn, other: SignedIn, user: TestUser) =>
          csrfPost('/api/v1/auth/password/change', other, {
            currentPassword: user.password,
            newPassword: OTHER_PASSWORD,
          }).expect(200),
        'PASSWORD_CHANGED',
      ],
    ] as const)(
      'rejects a request whose session was ended by %s after it was read',
      async (_label, revoke, reason) => {
        const user = await createTestUser(app);
        const session = await signIn(app, user);
        const other = await signIn(app, user);
        clock.advance(ACTIVITY_DUE);

        let afterRevocation: Awaited<ReturnType<typeof sessionRow>> | undefined;
        afterSessionRead(async () => {
          await revoke(session, other, user);
          afterRevocation = await sessionRow(session.body.session.id);
        });
        const res = await me(session.cookie);

        expect(res.status).toBe(401);
        expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('UNAUTHENTICATED');
        const row = await sessionRow(session.body.session.id);
        expect(row.revokedReason).toBe(reason);
        // The stale request wrote nothing after the revocation: not extended, not touched.
        expect(row.lastSeenAt).toEqual(afterRevocation?.lastSeenAt);
        expect(row.idleExpiresAt).toEqual(afterRevocation?.idleExpiresAt);
      },
    );

    it.each([
      ['deactivation', { status: 'DEACTIVATED' as const }],
      ['administrator credential reset', { credentialState: 'RESET_REQUIRED' as const }],
    ])(
      'rejects, and does not extend, a session whose account had %s committed after the read',
      async (_label, change) => {
        const user = await createTestUser(app);
        const session = await signIn(app, user);
        clock.advance(ACTIVITY_DUE);
        const before = await sessionRow(session.body.session.id);

        afterSessionRead(() => prisma.user.update({ where: { id: user.id }, data: change }));
        expect((await me(session.cookie)).status).toBe(401);

        const after = await sessionRow(session.body.session.id);
        expect(after.lastSeenAt).toEqual(before.lastSeenAt);
        expect(after.idleExpiresAt).toEqual(before.idleExpiresAt);
        // The next request classifies the new state and ends the session for good.
        expect((await me(session.cookie)).status).toBe(401);
        expect((await sessionRow(session.body.session.id)).revokedReason).toBe('ACCOUNT_INACTIVE');
      },
    );

    it('documents the in-flight boundary: within the write interval, validation is the read', async () => {
      // No activity write is due, so the validation read is the last database step. A
      // revocation that commits after it is linearised after this request (which therefore
      // completes) and takes effect from the next request.
      const user = await createTestUser(app);
      const session = await signIn(app, user);
      clock.advance(10_000);

      afterSessionRead(() =>
        prisma.session.update({
          where: { id: session.body.session.id },
          data: { revokedAt: clock.now(), revokedReason: 'USER_REVOKED' },
        }),
      );
      expect((await me(session.cookie)).status).toBe(200);
      expect((await me(session.cookie)).status).toBe(401);
    });

    it('a revocation committed before the read is always honoured', async () => {
      const user = await createTestUser(app);
      const session = await signIn(app, user);
      await csrfPost('/api/v1/auth/logout', session).expect(204);
      clock.advance(10_000);
      expect((await me(session.cookie)).status).toBe(401);
      clock.advance(ACTIVITY_DUE);
      expect((await me(session.cookie)).status).toBe(401);
    });
  });

  describe('sign-in vs concurrent account changes', () => {
    async function expectStaleSignInRejected(user: TestUser) {
      const res = await login(user);
      expect(res.status).toBe(401);
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('INVALID_CREDENTIALS');
      expect(res.headers['set-cookie']).toBeUndefined();
      return res;
    }

    it('does not issue a session when the password changed during verification', async () => {
      const user = await createTestUser(app);
      const otherDevice = await signIn(app, user);
      const sessionsBefore = await prisma.session.count({ where: { userId: user.id } });

      afterPasswordVerified(() =>
        csrfPost('/api/v1/auth/password/change', otherDevice, {
          currentPassword: user.password,
          newPassword: OTHER_PASSWORD,
        }).expect(200),
      );
      const res = await expectStaleSignInRejected(user);

      // Only the rotated session from the password change was added.
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(sessionsBefore + 1);
      const failure = await prisma.auditEvent.findFirstOrThrow({
        where: { correlationId: res.headers['x-correlation-id'] as string },
      });
      expect(failure).toMatchObject({
        action: 'auth.login.failed',
        details: { reason: 'account_changed' },
      });
      // The new password works; the stale verification bought nothing.
      await signIn(app, { email: user.email, password: OTHER_PASSWORD });
    });

    it.each([
      ['deactivated', { status: 'DEACTIVATED' as const }],
      ['reset by an administrator', { credentialState: 'RESET_REQUIRED' as const }],
    ])(
      'does not issue a session when the account was %s during verification',
      async (_l, change) => {
        const user = await createTestUser(app);
        afterPasswordVerified(() => prisma.user.update({ where: { id: user.id }, data: change }));
        await expectStaleSignInRejected(user);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      },
    );

    it('does not issue a session when the stored hash was replaced during verification', async () => {
      const user = await createTestUser(app);
      const replacement = await hasher.hash(OTHER_PASSWORD);
      afterPasswordVerified(() =>
        prisma.passwordCredential.update({
          where: { userId: user.id },
          data: { passwordHash: replacement },
        }),
      );
      await expectStaleSignInRejected(user);
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    });

    it('stale sign-ins look exactly like wrong passwords (no enumeration signal)', async () => {
      const user = await createTestUser(app);
      afterPasswordVerified(() =>
        prisma.user.update({ where: { id: user.id }, data: { status: 'DEACTIVATED' } }),
      );
      const stale = await login(user);
      const wrong = await login({ email: user.email, password: WRONG_PASSWORD });
      const strip = (res: request.Response) => {
        const { correlationId: _c, ...rest } = problemDetailsSchema.parse(JSON.parse(res.text));
        return { status: res.status, rest };
      };
      expect(strip(stale)).toEqual(strip(wrong));
    });

    it('keeps the attempt counted (pessimistic lockout accounting is unchanged)', async () => {
      const user = await createTestUser(app);
      const replacement = await hasher.hash(OTHER_PASSWORD);
      afterPasswordVerified(() =>
        prisma.passwordCredential.update({
          where: { userId: user.id },
          data: { passwordHash: replacement },
        }),
      );
      await expectStaleSignInRejected(user);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row.failedLoginCount).toBe(1);
      expect(row.lockedUntil).toBeNull();
    });

    it('serialises with a password change: a change waiting on the account lock revokes the new session', async () => {
      const user = await createTestUser(app);
      const otherDevice = await signIn(app, user);
      let changeCompletedWhileLoginHeldLock = false;
      let change: Promise<request.Response> | undefined;

      // Inside the sign-in transaction, after the account lock is taken.
      const originalIssue = sessions.issue.bind(sessions);
      vi.spyOn(sessions, 'issue').mockImplementationOnce(async (tx, userId) => {
        change = csrfPost('/api/v1/auth/password/change', otherDevice, {
          currentPassword: user.password,
          newPassword: OTHER_PASSWORD,
        }).then((res) => res);
        // Give the change ample time to run up to the lock; it must not get past it.
        const finished = await Promise.race([
          change.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 750)),
        ]);
        changeCompletedWhileLoginHeldLock = finished;
        return originalIssue(tx, userId);
      });

      const signedIn = await login(user);
      expect(signedIn.status).toBe(200);
      expect(changeCompletedWhileLoginHeldLock).toBe(false);
      expect((await change)?.status).toBe(200);

      // The change committed after the sign-in, so it saw and revoked the new session.
      const newSessionId = (signedIn.body as { session: { id: string } }).session.id;
      expect((await sessionRow(newSessionId)).revokedReason).toBe('PASSWORD_CHANGED');
    });
  });

  describe('password change vs concurrent changes', () => {
    it('a change whose session was revoked during verification writes nothing', async () => {
      const user = await createTestUser(app);
      const device = await signIn(app, user);
      const otherDevice = await signIn(app, user);

      // Verification of the current password (first verify call) completes, then the other
      // device signs this one out.
      afterPasswordVerified(() =>
        request(server())
          .delete(`/api/v1/auth/sessions/${device.body.session.id}`)
          .set('cookie', otherDevice.cookie)
          .set('x-csrf-token', otherDevice.csrfToken)
          .expect(204),
      );
      const res = await csrfPost('/api/v1/auth/password/change', device, {
        currentPassword: user.password,
        newPassword: OTHER_PASSWORD,
      });
      expect(res.status).toBe(401);
      // Old password still valid: the change was rolled back entirely.
      await signIn(app, user);
    });

    it('two concurrent changes cannot both succeed against the same old password', async () => {
      const user = await createTestUser(app);
      const first = await signIn(app, user);
      const second = await signIn(app, user);
      const thirdPassword = ['Amber', 'Valley', 'Ferry', '5150'].join('-');

      afterPasswordVerified(() =>
        csrfPost('/api/v1/auth/password/change', second, {
          currentPassword: user.password,
          newPassword: thirdPassword,
        }).expect(200),
      );
      const res = await csrfPost('/api/v1/auth/password/change', first, {
        currentPassword: user.password,
        newPassword: OTHER_PASSWORD,
      });
      expect(res.status).toBe(401);
      // The committed change wins; the stale one wrote nothing.
      await signIn(app, { email: user.email, password: thirdPassword });
      expect((await login({ email: user.email, password: OTHER_PASSWORD })).status).toBe(401);
    });
  });
});
