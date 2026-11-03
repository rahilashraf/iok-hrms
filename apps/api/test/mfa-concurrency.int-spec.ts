import type { INestApplication } from '@nestjs/common';
import {
  challengeEnrollmentConfirmedResponseSchema,
  mfaChallengeResponseSchema,
  mfaEnrollmentSetupSchema,
} from '@iok/contracts';
import { Secret } from 'otpauth';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessMutations } from '../src/access/access-mutation.js';
import { LoginProtection } from '../src/auth/login-protection.js';
import { hashSessionToken } from '../src/auth/session/session-token.js';
import { totpAt } from '../src/auth/mfa/totp.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { actorWith } from './support/access.js';
import { authenticators, type TestUser } from './support/identity.js';
import { authed } from './support/invitations.js';

const STEP = 30_000;

/**
 * Deterministic MFA races. Each test pauses requests right after they claimed their attempt
 * (`countSecondFactorAttempt`), i.e. after the challenge was checked and before the locked
 * transaction, then releases them together or runs a competing change in that gap.
 */
describe('MFA concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let protection: LoginProtection;
  const clock = new ManualClock();

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
    protection = app.get(LoginProtection);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clock.advance(STEP);
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: object) =>
    request(httpServer(app))
      .post(`/api/v1${path}`)
      .send(body)
      .then((r) => r);

  async function challenge(user: Pick<TestUser, 'email' | 'password'>) {
    const res = await post('/auth/login', { email: user.email, password: user.password });
    expect(res.status, res.text).toBe(202);
    return mfaChallengeResponseSchema.parse(res.body).mfaChallenge.token;
  }

  /** Hold the next `count` second-factor attempts until all have arrived, then release. */
  function barrier(count: number): void {
    const original = protection.countSecondFactorAttempt.bind(protection);
    let arrived = 0;
    let release!: () => void;
    const all = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(protection, 'countSecondFactorAttempt').mockImplementation(async (userId) => {
      const result = await original(userId);
      arrived += 1;
      if (arrived === count) release();
      await all;
      return result;
    });
  }

  /** Run `between` once, after the next attempt was claimed and before its transaction. */
  function afterClaim(between: () => Promise<void>): void {
    const original = protection.countSecondFactorAttempt.bind(protection);
    vi.spyOn(protection, 'countSecondFactorAttempt').mockImplementationOnce(async (userId) => {
      const result = await original(userId);
      await between();
      return result;
    });
  }

  const sessionsOf = (userId: string) => prisma.session.count({ where: { userId } });

  it('the same code submitted twice to one challenge at once: exactly one session', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const before = await sessionsOf(admin.user.id);
    const token = await challenge(admin.user);
    clock.advance(STEP); // the sign-in helper used the current step
    const code = totpAt(device?.secret ?? new Uint8Array(), clock.nowMs());
    barrier(2);
    const results = await Promise.all([
      post('/auth/mfa/challenge/verify', { challengeToken: token, code }),
      post('/auth/mfa/challenge/verify', { challengeToken: token, code }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await sessionsOf(admin.user.id)).toBe(before + 1);
  });

  it('the same TOTP step used by two operations at once: accepted once (replay protection under the row lock)', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    clock.advance(STEP);
    const code = totpAt(device?.secret ?? new Uint8Array(), clock.nowMs());
    const results = await Promise.all(
      [1, 2].map(() =>
        authed(app, admin)
          .post('/auth/mfa/recovery-codes', { code })
          .then((r) => r.status),
      ),
    );
    expect(results.sort()).toEqual([200, 401]);
  });

  it('a newer sign-in revokes the older challenge: only the newest can complete', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const older = await challenge(admin.user);
    const newer = await challenge(admin.user);
    clock.advance(STEP);
    const code = totpAt(device?.secret ?? new Uint8Array(), clock.nowMs());
    expect((await post('/auth/mfa/challenge/verify', { challengeToken: older, code })).status).toBe(
      401,
    );
    expect((await post('/auth/mfa/challenge/verify', { challengeToken: newer, code })).status).toBe(
      200,
    );
  });

  it('two different recovery codes on one challenge at once: one session; the loser’s code stays unused', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const device = authenticators.get(owner.user.email.toLowerCase());
    const [codeA = '', codeB = ''] = device?.recoveryCodes.splice(0, 2) ?? [];
    const before = await sessionsOf(owner.user.id);
    const token = await challenge(owner.user);
    barrier(2);
    const results = await Promise.all([
      post('/auth/mfa/challenge/recover', { challengeToken: token, recoveryCode: codeA }),
      post('/auth/mfa/challenge/recover', { challengeToken: token, recoveryCode: codeB }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await sessionsOf(owner.user.id)).toBe(before + 1);
    expect(
      await prisma.recoveryCode.count({ where: { userId: owner.user.id, usedAt: { not: null } } }),
    ).toBe(1);
  });

  it('the same recovery code submitted twice at once: redeemed exactly once', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const device = authenticators.get(owner.user.email.toLowerCase());
    const code = device?.recoveryCodes.shift() ?? '';
    const token = await challenge(owner.user);
    barrier(2);
    const results = await Promise.all([
      post('/auth/mfa/challenge/recover', { challengeToken: token, recoveryCode: code }),
      post('/auth/mfa/challenge/recover', { challengeToken: token, recoveryCode: code }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(
      await prisma.recoveryCode.count({ where: { userId: owner.user.id, usedAt: { not: null } } }),
    ).toBe(1);
  });

  it('two confirmations of one enrollment at once: one authenticator, one session', async () => {
    const user = await actorWith(app, ['EMPLOYEE']); // a role-less sign-in, then made Admin
    await prisma.userRoleGrant.create({
      data: {
        userId: user.user.id,
        roleId: (await prisma.role.findUniqueOrThrow({ where: { key: 'ADMIN' } })).id,
        scopeType: 'ORGANIZATION',
        validFrom: new Date(Date.UTC(2026, 0, 1)),
        grantedAt: new Date(Date.UTC(2026, 0, 1)),
      },
    });
    const res = await post('/auth/login', { email: user.user.email, password: user.user.password });
    const { token, purpose } = mfaChallengeResponseSchema.parse(res.body).mfaChallenge;
    expect(purpose).toBe('ENROLL');
    const setup = mfaEnrollmentSetupSchema.parse(
      (await post('/auth/mfa/challenge/enrollment', { challengeToken: token })).body,
    );
    const code = totpAt(new Uint8Array(Secret.fromBase32(setup.secret).buffer), clock.nowMs());
    const before = await sessionsOf(user.user.id);
    barrier(2);
    const results = await Promise.all([
      post('/auth/mfa/challenge/enrollment/confirm', { challengeToken: token, code }),
      post('/auth/mfa/challenge/enrollment/confirm', { challengeToken: token, code }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = results.find((r) => r.status === 200);
    expect(
      challengeEnrollmentConfirmedResponseSchema.parse(winner?.body).recoveryCodes,
    ).toHaveLength(10);
    expect(
      await prisma.totpCredential.count({ where: { userId: user.user.id, status: 'ACTIVE' } }),
    ).toBe(1);
    expect(await sessionsOf(user.user.id)).toBe(before + 1);
    expect(
      await prisma.recoveryCode.count({ where: { userId: user.user.id, revokedAt: null } }),
    ).toBe(10);
  });

  it('deactivated during an MFA challenge: no session', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const token = await challenge(admin.user);
    clock.advance(STEP); // a fresh step: a failure here is never a replay
    afterClaim(async () => {
      await authed(app, owner)
        .post(`/users/${admin.user.id}/deactivate`, { reason: 'Left' })
        .expect(200);
    });
    const res = await post('/auth/mfa/challenge/verify', {
      challengeToken: token,
      code: totpAt(device?.secret ?? new Uint8Array(), clock.nowMs()),
    });
    expect(res.status).toBe(401);
    expect(await failureReason(admin.user.id)).toBe('account_changed');
    expect(await prisma.session.count({ where: { userId: admin.user.id, revokedAt: null } })).toBe(
      0,
    );
  });

  it('password reset during an MFA challenge: the challenge dies with the old password', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const token = await challenge(admin.user);
    clock.advance(STEP); // a fresh step: a failure here is never a replay
    afterClaim(async () => {
      await authed(app, owner)
        .post('/password-resets', { userId: admin.user.id, reason: 'Forgot' })
        .expect(201);
    });
    const res = await post('/auth/mfa/challenge/verify', {
      challengeToken: token,
      code: totpAt(device?.secret ?? new Uint8Array(), clock.nowMs()),
    });
    expect(res.status).toBe(401);
    expect(await failureReason(admin.user.id)).toBe('account_changed');
    expect(await prisma.session.count({ where: { userId: admin.user.id, revokedAt: null } })).toBe(
      0,
    );
    expect(
      await prisma.mfaChallenge.count({
        where: { userId: admin.user.id, revocationReason: 'password_reset', consumedAt: null },
      }),
    ).toBe(1);
  });

  it('a burst of wrong codes cannot exceed the per-challenge attempt limit', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const token = await challenge(admin.user);
    const wrong = totpAt(device?.secret ?? new Uint8Array(), clock.nowMs() + 20 * STEP);
    barrier(5); // exactly five attempts can be claimed (MFA_CHALLENGE_MAX_ATTEMPTS = 5)
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        post('/auth/mfa/challenge/verify', { challengeToken: token, code: wrong }),
      ),
    );
    expect(results.every((r) => r.status === 401)).toBe(true);
    const row = await prisma.mfaChallenge.findFirstOrThrow({
      where: { tokenHash: hashSessionToken(token) },
    });
    expect(row.attempts).toBe(5);
    expect(row.consumedAt).toBeNull();
  });

  it('defence in depth: an access mutation re-checks MFA assurance inside its transaction', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    // A session of a privileged account that never proved the factor (cannot normally exist
    // past the guard; simulated directly).
    await prisma.session.update({
      where: { id: admin.session.body.session.id },
      data: { mfaVerifiedAt: null },
    });
    const auth = {
      user: admin.session.body.user,
      session: { id: admin.session.body.session.id } as never,
      token: 'unused',
      mfaEnrolled: true,
    };
    await expect(
      app.get(AccessMutations).run(auth as never, ['users.manage'], () => Promise.resolve('ran')),
    ).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
  });

  /** The recorded reason for the latest failed completion of this account's challenge. */
  async function failureReason(userId: string): Promise<unknown> {
    const events = await prisma.auditEvent.findMany({
      where: {
        action: 'auth.mfa.verification_failed',
        details: { path: ['userId'], equals: userId },
      },
    });
    return (events.at(-1)?.details as { reason?: string } | null)?.reason;
  }

  it('MFA reset during a challenge: the challenge is revoked', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const device = authenticators.get(admin.user.email.toLowerCase());
    const token = await challenge(admin.user);
    clock.advance(STEP); // a fresh step: a failure here is never a replay
    afterClaim(async () => {
      await authed(app, owner)
        .post(`/users/${admin.user.id}/mfa/reset`, { reason: 'Lost phone' })
        .expect(200);
    });
    const res = await post('/auth/mfa/challenge/verify', {
      challengeToken: token,
      code: totpAt(device?.secret ?? new Uint8Array(), clock.nowMs()),
    });
    expect(res.status).toBe(401);
    expect(await failureReason(admin.user.id)).toBe('account_changed');
  });
});
