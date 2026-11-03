import type { INestApplication } from '@nestjs/common';
import { invitationIssuedResponseSchema, passwordResetIssuedResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PasswordHasher } from '../src/auth/password/password-hasher.js';
import { SessionService } from '../src/auth/session/session.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import {
  authed,
  invitationBody,
  NEW_PASSWORD,
  publicPost,
  settlesWithin,
  tokenFromLink,
} from './support/invitations.js';

/**
 * Deterministic interleavings for invitations, activation and password resets. Each test
 * pauses one operation at a known point (a spy on a real method) and runs the competing
 * operation there, then lets the first continue.
 *
 * Interception points:
 * - `authz.loadGrants(…, tx)`: inside the locked transaction (AccessMutations, acceptance);
 * - `hasher.hash`: after a public token was checked, before the locked transaction;
 * - `hasher.verify` / `sessions.issue`: before / inside the sign-in transaction.
 */
describe('identity concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authz: AuthorizationService;
  let hasher: PasswordHasher;
  let sessions: SessionService;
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
    authz = app.get(AuthorizationService);
    hasher = app.get(PasswordHasher);
    sessions = app.get(SessionService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Run `inside` the first time authority is re-read inside a locked transaction. */
  function insideLockedTransaction(inside: () => Promise<void>): void {
    const original = authz.loadGrants.bind(authz);
    let fired = false;
    vi.spyOn(authz, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader && !fired) {
        fired = true;
        await inside();
      }
      return original(userId, reader);
    });
  }

  /** Run `between` after the public token check, before the locked transaction. */
  function beforeLockedTransaction(between: () => Promise<void>): void {
    const original = hasher.hash.bind(hasher);
    let fired = false;
    vi.spyOn(hasher, 'hash').mockImplementation(async (password) => {
      const hash = await original(password);
      if (!fired) {
        fired = true;
        await between();
      }
      return hash;
    });
  }

  async function invitation(
    actor: Actor,
    roles: Parameters<typeof invitationBody>[1] = ['EMPLOYEE'],
  ) {
    const res = await authed(app, actor).post('/invitations', await invitationBody(app, roles));
    expect(res.status, res.text).toBe(201);
    const parsed = invitationIssuedResponseSchema.parse(res.body);
    return { ...parsed, token: tokenFromLink(parsed.activationUrl) };
  }

  const complete = (token: string) =>
    publicPost(app, '/activation/complete', { token, password: NEW_PASSWORD }).then((r) => r);

  async function expectNotActivated(userId: string) {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { passwordCredential: true, roleGrants: true },
    });
    expect(user.status).not.toBe('ACTIVE');
    expect(user.passwordCredential).toBeNull();
    expect(user.roleGrants).toEqual([]);
  }

  it('two administrators inviting the same email: one invitation, the other gets 409', async () => {
    const a = await actorWith(app, ['OWNER']);
    const b = await actorWith(app, ['OWNER']);
    const body = await invitationBody(app, ['EMPLOYEE']);
    let second: Promise<request.Response> | undefined;

    insideLockedTransaction(async () => {
      second = authed(app, b)
        .post('/invitations', body)
        .then((r) => r);
      // Blocked on the access-control lock held by the first request.
      expect(await settlesWithin(second, 300)).toBe(false);
    });
    const first = await authed(app, a).post('/invitations', body);
    expect(first.status).toBe(201);
    const secondRes = await second;
    expect(secondRes?.status).toBe(409);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: body.email } });
    expect(await prisma.invitation.count({ where: { userId: user.id } })).toBe(1);
  });

  it('the creator losing authority mid-request: nothing is created', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const body = await invitationBody(app, ['EMPLOYEE']);
    insideLockedTransaction(async () => {
      await prisma.userRoleGrant.updateMany({
        where: { userId: admin.user.id },
        data: { revokedAt: clock.now(), revokedById: owner.user.id, revocationReason: 'REVOKED' },
      });
    });
    const res = await authed(app, admin).post('/invitations', body);
    expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { email: body.email } })).toBe(0);
  });

  it('two simultaneous acceptances of one link: exactly one succeeds', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const result = await invitation(owner);

    // Both requests pass the token check before either reaches the locked transaction.
    const original = hasher.hash.bind(hasher);
    let arrived = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(hasher, 'hash').mockImplementation(async (password) => {
      arrived += 1;
      if (arrived === 2) release();
      await bothArrived;
      return original(password);
    });

    const responses = await Promise.all([complete(result.token), complete(result.token)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(
      await prisma.passwordCredential.count({ where: { userId: result.invitation.userId } }),
    ).toBe(1);
    expect(await prisma.userRoleGrant.count({ where: { userId: result.invitation.userId } })).toBe(
      1,
    );
    expect(
      await prisma.auditEvent.count({
        where: { action: 'identity.account.activated', subjectId: result.invitation.userId },
      }),
    ).toBe(1);
  });

  it('revocation before the acceptance transaction wins: the account is not activated', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const result = await invitation(owner);
    beforeLockedTransaction(async () => {
      await authed(app, owner)
        .post(`/invitations/${result.invitation.id}/revoke`, { reason: 'Cancelled' })
        .expect(200);
    });
    expect((await complete(result.token)).status).toBe(400);
    await expectNotActivated(result.invitation.userId);
  });

  it('acceptance in progress wins over a revocation: the revocation waits, then finds nothing pending', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const result = await invitation(owner);
    let revoke: Promise<request.Response> | undefined;
    // The first locked re-read of authority is the acceptance's (the link is public, so no
    // authorization happens before it).
    insideLockedTransaction(async () => {
      revoke = authed(app, owner)
        .post(`/invitations/${result.invitation.id}/revoke`, { reason: 'Too late' })
        .then((r) => r);
      expect(await settlesWithin(revoke, 300)).toBe(false);
    });
    const accepted = await complete(result.token);
    expect(accepted.status).toBe(200);
    expect((await revoke)?.status).toBe(404);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: result.invitation.userId } });
    expect(user.status).toBe('ACTIVE');
  });

  it('expiry while the password is being hashed: refused', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const result = await invitation(owner);
    const expiry = new Date(result.invitation.expiresAt).getTime();
    const start = clock.nowMs();
    beforeLockedTransaction(() => {
      clock.advance(expiry - clock.nowMs());
      return Promise.resolve();
    });
    try {
      expect((await complete(result.token)).status).toBe(400);
      await expectNotActivated(result.invitation.userId);
    } finally {
      clock.advance(start - clock.nowMs());
    }
  });

  it('revoking the inviter’s role during an acceptance waits for it (serialised by the lock)', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const result = await invitation(admin);
    const adminGrant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: admin.user.id, revokedAt: null },
    });
    let revokeRole: Promise<request.Response> | undefined;
    // Inside the acceptance's locked transaction, just before it re-reads the inviter's grants.
    insideLockedTransaction(async () => {
      revokeRole = authed(app, owner)
        .post(`/access/grants/${adminGrant.id}/revoke`, { reason: 'Role change' })
        .then((r) => r);
      expect(await settlesWithin(revokeRole, 300)).toBe(false);
    });
    expect((await complete(result.token)).status).toBe(200);
    expect((await revokeRole)?.status).toBe(200);
  });

  it('the inviter deactivated while the invitee activates: refused and the invitation consumed', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const result = await invitation(admin);
    beforeLockedTransaction(async () => {
      await prisma.user.update({ where: { id: admin.user.id }, data: { status: 'DEACTIVATED' } });
    });
    expect((await complete(result.token)).status).toBe(400);
    await expectNotActivated(result.invitation.userId);
    const row = await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } });
    expect(row).toMatchObject({ status: 'REVOKED', revocationReason: 'inviter_authority_lost' });
  });

  it('the invited account deactivated while activating: refused', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const result = await invitation(owner);
    beforeLockedTransaction(async () => {
      await prisma.user.update({
        where: { id: result.invitation.userId },
        data: { status: 'DEACTIVATED' },
      });
    });
    expect((await complete(result.token)).status).toBe(400);
    await expectNotActivated(result.invitation.userId);
    const row = await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } });
    expect(row).toMatchObject({ status: 'REVOKED', revocationReason: 'account_unavailable' });
  });

  describe('password reset versus sign-in', () => {
    async function resetFor(actor: Actor, userId: string) {
      const res = await authed(app, actor).post('/password-resets', {
        userId,
        reason: 'Locked out',
      });
      expect(res.status, res.text).toBe(201);
      return passwordResetIssuedResponseSchema.parse(res.body);
    }

    const login = (email: string, password: string) =>
      request(httpServer(app))
        .post('/api/v1/auth/login')
        .send({ email, password })
        .then((r) => r);

    it('a reset issued while the old password is being verified: the sign-in fails', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await actorWith(app, ['EMPLOYEE'], 'Reset Target');
      const original = hasher.verify.bind(hasher);
      let fired = false;
      vi.spyOn(hasher, 'verify').mockImplementation(async (hash, password) => {
        const ok = await original(hash, password);
        if (!fired) {
          fired = true;
          await resetFor(owner, user.user.id);
        }
        return ok;
      });
      const res = await login(user.user.email, user.user.password);
      expect(res.status).toBe(401);
      expect(await prisma.session.count({ where: { userId: user.user.id, revokedAt: null } })).toBe(
        0,
      );
    });

    it('a reset issued while a sign-in transaction holds the account: the new session is revoked', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await actorWith(app, ['EMPLOYEE'], 'Reset Target');
      const original = sessions.issue.bind(sessions);
      let reset: Promise<unknown> | undefined;
      vi.spyOn(sessions, 'issue').mockImplementationOnce(async (tx, userId) => {
        const issued = await original(tx, userId);
        reset = resetFor(owner, user.user.id);
        // Waits for the sign-in transaction's row lock on the account.
        expect(await settlesWithin(reset, 300)).toBe(false);
        return issued;
      });
      const res = await login(user.user.email, user.user.password);
      expect(res.status).toBe(200);
      await reset;
      const cookie = String(([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]).split(
        ';',
      )[0];
      await request(httpServer(app))
        .get('/api/v1/auth/me')
        .set('cookie', cookie ?? '')
        .expect(401);
      expect(await prisma.session.count({ where: { userId: user.user.id, revokedAt: null } })).toBe(
        0,
      );
    });

    it('a newer reset issued while completing an older one: the older link is refused', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await actorWith(app, ['EMPLOYEE'], 'Reset Target');
      const first = await resetFor(owner, user.user.id);
      beforeLockedTransaction(async () => {
        await resetFor(owner, user.user.id);
      });
      const res = await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(first.resetUrl),
        password: NEW_PASSWORD,
      });
      expect(res.status).toBe(400);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
      expect(row.credentialState).toBe('RESET_REQUIRED');
    });
  });
});
