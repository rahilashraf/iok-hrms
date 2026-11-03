import type { INestApplication } from '@nestjs/common';
import {
  invitationIssuedResponseSchema,
  passwordResetIssuedResponseSchema,
  reactivateUserResponseSchema,
  type SystemRoleKey,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthorizationService } from '../src/access/authorization.service.js';
import { PasswordHasher } from '../src/auth/password/password-hasher.js';
import { SessionService } from '../src/auth/session/session.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn, TEST_PASSWORD } from './support/identity.js';
import {
  authed,
  invitationBody,
  NEW_PASSWORD,
  publicPost,
  settlesWithin,
  tokenFromLink,
} from './support/invitations.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const config = () =>
  testConfig({
    LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
    LOGIN_RATE_LIMIT_PER_IP: '10000',
    ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '10000',
  });

/**
 * Deterministic interleavings for user administration. One operation is paused at a known
 * point (a spy on a real method) while the competing operation runs:
 * - `authz.loadGrants(…, tx)`: inside an access mutation's locked transaction, after the
 *   actor's session check;
 * - `prisma.$transaction`: after the request was authorised, before the locked transaction;
 * - `hasher.verify` / `hasher.hash` / `sessions.issue` / `sessions.loadSession`: sign-in,
 *   activation and session-validation steps.
 */
function interleavings(app: () => INestApplication) {
  const authz = () => app().get(AuthorizationService);

  /** Run `inside` the first time authority is re-read inside a locked transaction. */
  function insideLockedTransaction(inside: () => Promise<void>): void {
    const service = authz();
    const original = service.loadGrants.bind(service);
    let fired = false;
    vi.spyOn(service, 'loadGrants').mockImplementation(async (userId, reader) => {
      if (reader && !fired) {
        fired = true;
        await inside();
      }
      return original(userId, reader);
    });
  }

  /** Run `before` once, just before the next interactive transaction starts. */
  function beforeNextTransaction(before: () => Promise<void>): void {
    const prisma = app().get(PrismaService);
    const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let fired = false;
    vi.spyOn(prisma, '$transaction').mockImplementation(async (...args: unknown[]) => {
      if (!fired && typeof args[0] === 'function') {
        fired = true;
        await before();
      }
      return original(...args);
    });
  }

  return { insideLockedTransaction, beforeNextTransaction };
}

describe('user administration concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let hasher: PasswordHasher;
  let sessions: SessionService;
  const clock = new ManualClock();
  const { insideLockedTransaction, beforeNextTransaction } = interleavings(() => app);

  beforeAll(async () => {
    app = await startApp(config(), { clock });
    prisma = app.get(PrismaService);
    hasher = app.get(PasswordHasher);
    sessions = app.get(SessionService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const target = (roles: SystemRoleKey[] = ['EMPLOYEE']) => actorWith(app, roles, 'Target Person');
  const me = (cookie: string) =>
    request(httpServer(app))
      .get('/api/v1/auth/me')
      .set('cookie', cookie)
      .then((r) => r);
  const login = (email: string, password: string) =>
    request(httpServer(app))
      .post('/api/v1/auth/login')
      .send({ email, password })
      .then((r) => r);
  const deactivate = (actor: Actor, userId: string) =>
    authed(app, actor)
      .post(`/users/${userId}/deactivate`, { reason: 'Concurrent' })
      .then((r) => r);
  const activeSessions = (userId: string) =>
    prisma.session.count({ where: { userId, revokedAt: null } });

  it('two administrators editing one account: the second gets 409, no lost update', async () => {
    const a = await actorWith(app, ['ADMIN']);
    const b = await actorWith(app, ['ADMIN']);
    const user = await target();
    let second: Promise<request.Response> | undefined;
    insideLockedTransaction(async () => {
      second = authed(app, b)
        .patch(`/users/${user.user.id}`, { version: 1, displayName: 'Name B' })
        .then((r) => r);
      expect(await settlesWithin(second, 300)).toBe(false);
    });
    await authed(app, a)
      .patch(`/users/${user.user.id}`, { version: 1, displayName: 'Name A' })
      .expect(200);
    expect((await second)?.status).toBe(409);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
    expect(row).toMatchObject({ displayName: 'Name A', version: 2 });
  });

  it('role revocation during an account update: the update is refused and nothing changes', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const user = await target();
    insideLockedTransaction(async () => {
      await prisma.userRoleGrant.updateMany({
        where: { userId: admin.user.id },
        data: { revokedAt: clock.now(), revokedById: owner.user.id, revocationReason: 'REVOKED' },
      });
    });
    const res = await authed(app, admin).patch(`/users/${user.user.id}`, {
      version: 1,
      displayName: 'Too late',
    });
    expect(res.status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } })).displayName).toBe(
      'Target Person',
    );
  });

  it('administrator privilege revoked during a deactivation: refused, account untouched', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const admin = await actorWith(app, ['ADMIN']);
    const user = await target();
    const adminGrant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: admin.user.id, revokedAt: null },
    });
    // Authorised by the guard as an Admin; the role is revoked (through the API) before the
    // deactivation's locked transaction starts.
    beforeNextTransaction(async () => {
      await authed(app, owner)
        .post(`/access/grants/${adminGrant.id}/revoke`, { reason: 'Role removed' })
        .expect(200);
    });
    const res = await deactivate(admin, user.user.id);
    expect(res.status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } })).status).toBe(
      'ACTIVE',
    );
  });

  it('session revoked during an authenticated request: the mutation does not run', async () => {
    const owner = await actorWith(app, ['OWNER']);
    const user = await target();
    beforeNextTransaction(async () => {
      await request(httpServer(app))
        .post('/api/v1/auth/logout')
        .set('cookie', owner.session.cookie)
        .set('x-csrf-token', owner.session.csrfToken)
        .expect(204);
    });
    const res = await deactivate(owner, user.user.id);
    expect(res.status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } })).status).toBe(
      'ACTIVE',
    );
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'access.denied',
          actorUserId: owner.user.id,
          details: { path: ['cause'], equals: 'session_ended' },
        },
      }),
    ).toBe(1);
  });

  describe('deactivation versus sign-in and session use', () => {
    it('deactivated while the password is being verified: the sign-in fails', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const original = hasher.verify.bind(hasher);
      vi.spyOn(hasher, 'verify').mockImplementationOnce(async (hash, password) => {
        const ok = await original(hash, password);
        expect((await deactivate(owner, user.user.id)).status).toBe(200);
        return ok;
      });
      expect((await login(user.user.email, user.user.password)).status).toBe(401);
      expect(await activeSessions(user.user.id)).toBe(0);
    });

    it('deactivated while a sign-in holds the account: it waits, then revokes the new session', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      const original = sessions.issue.bind(sessions);
      let pending: Promise<request.Response> | undefined;
      vi.spyOn(sessions, 'issue').mockImplementationOnce(async (tx, userId) => {
        const issued = await original(tx, userId);
        pending = deactivate(owner, user.user.id);
        expect(await settlesWithin(pending, 300)).toBe(false);
        return issued;
      });
      const res = await login(user.user.email, user.user.password);
      expect(res.status).toBe(200);
      expect((await pending)?.status).toBe(200);
      const cookie = String(([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]).split(
        ';',
      )[0];
      expect((await me(cookie ?? '')).status).toBe(401);
      expect(await activeSessions(user.user.id)).toBe(0);
    });

    it('deactivated between session validation and the activity write: the request is refused', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const user = await target();
      clock.advance(61_000); // activity write due
      try {
        type LoadSession = (hash: Uint8Array) => Promise<unknown>;
        const loader = sessions as unknown as { loadSession: LoadSession };
        const original = loader.loadSession.bind(sessions);
        let armed = true;
        // The first session read is the target's own request; the Owner's deactivation
        // request (which authenticates through the same method) runs in that gap.
        vi.spyOn(loader, 'loadSession').mockImplementation(async (hash) => {
          const result = await original(hash);
          if (armed) {
            armed = false;
            expect((await deactivate(owner, user.user.id)).status).toBe(200);
          }
          return result;
        });
        expect((await me(user.session.cookie)).status).toBe(401);
      } finally {
        clock.advance(-61_000);
      }
    });
  });

  describe('deactivation and reactivation versus links', () => {
    it('a reset issued while a deactivation holds the account fails afterwards', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const other = await actorWith(app, ['OWNER']);
      const user = await target();
      let reset: Promise<request.Response> | undefined;
      insideLockedTransaction(async () => {
        reset = authed(app, other)
          .post('/password-resets', { userId: user.user.id, reason: 'Concurrent' })
          .then((r) => r);
        expect(await settlesWithin(reset, 300)).toBe(false);
      });
      expect((await deactivate(owner, user.user.id)).status).toBe(200);
      expect((await reset)?.status).toBe(409);
      expect(
        await prisma.passwordResetToken.count({
          where: { userId: user.user.id, status: 'PENDING' },
        }),
      ).toBe(0);
    });

    it('a deactivation waiting behind a reset revokes the new reset link', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const other = await actorWith(app, ['OWNER']);
      const user = await target();
      let pending: Promise<request.Response> | undefined;
      insideLockedTransaction(async () => {
        pending = deactivate(other, user.user.id);
        expect(await settlesWithin(pending, 300)).toBe(false);
      });
      const reset = passwordResetIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/password-resets', { userId: user.user.id, reason: 'First' })
            .expect(201)
        ).body,
      );
      expect((await pending)?.status).toBe(200);
      const used = await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(reset.resetUrl),
        password: NEW_PASSWORD,
      });
      expect(used.status).toBe(400);
    });

    it('reactivation versus a password reset: serialised; the later link supersedes the earlier', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const other = await actorWith(app, ['OWNER']);
      const user = await target();
      await deactivate(owner, user.user.id);
      let reset: Promise<request.Response> | undefined;
      insideLockedTransaction(async () => {
        reset = authed(app, other)
          .post('/password-resets', { userId: user.user.id, reason: 'Concurrent' })
          .then((r) => r);
        expect(await settlesWithin(reset, 300)).toBe(false);
      });
      const reactivated = reactivateUserResponseSchema.parse(
        (
          await authed(app, owner)
            .post(`/users/${user.user.id}/reactivate`, { reason: 'Back' })
            .expect(200)
        ).body,
      );
      const second = passwordResetIssuedResponseSchema.parse((await reset)?.body);
      expect(
        (
          await publicPost(app, '/password-reset/complete', {
            token: tokenFromLink(reactivated.resetUrl),
            password: NEW_PASSWORD,
          })
        ).status,
      ).toBe(400);
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(second.resetUrl),
        password: NEW_PASSWORD,
      }).expect(200);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } });
      expect(row).toMatchObject({ status: 'ACTIVE', credentialState: 'PASSWORD_SET' });
    });

    it('deactivated while an invitation is being accepted: the activation fails', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const issued = invitationIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/invitations', await invitationBody(app, ['EMPLOYEE']))
            .expect(201)
        ).body,
      );
      const original = hasher.hash.bind(hasher);
      vi.spyOn(hasher, 'hash').mockImplementationOnce(async (password) => {
        const hash = await original(password);
        expect((await deactivate(owner, issued.invitation.userId)).status).toBe(200);
        return hash;
      });
      const res = await publicPost(app, '/activation/complete', {
        token: tokenFromLink(issued.activationUrl),
        password: NEW_PASSWORD,
      });
      expect(res.status).toBe(400);
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: issued.invitation.userId },
        include: { passwordCredential: true },
      });
      expect(user.status).toBe('DEACTIVATED');
      expect(user.passwordCredential).toBeNull();
    });

    it('a deactivation waiting behind an acceptance revokes the grants it just created', async () => {
      const owner = await actorWith(app, ['OWNER']);
      const other = await actorWith(app, ['OWNER']);
      const issued = invitationIssuedResponseSchema.parse(
        (
          await authed(app, owner)
            .post('/invitations', await invitationBody(app, ['EMPLOYEE']))
            .expect(201)
        ).body,
      );
      let pending: Promise<request.Response> | undefined;
      insideLockedTransaction(async () => {
        pending = deactivate(other, issued.invitation.userId);
        expect(await settlesWithin(pending, 300)).toBe(false);
      });
      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(issued.activationUrl),
        password: NEW_PASSWORD,
      }).expect(200);
      expect((await pending)?.status).toBe(200);
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: issued.invitation.userId },
        include: { roleGrants: true },
      });
      expect(user.status).toBe('DEACTIVATED');
      expect(user.roleGrants.map((g) => g.revocationReason)).toEqual(['ACCOUNT_DEACTIVATED']);
    });
  });

  it('email updates cannot race: email changes are not accepted at all (deferred)', async () => {
    const a = await actorWith(app, ['OWNER']);
    const b = await actorWith(app, ['OWNER']);
    const user = await target();
    const email = `wanted.${user.user.id}@example.test`;
    const results = await Promise.all(
      [a, b].map((actor) =>
        authed(app, actor)
          .patch(`/users/${user.user.id}`, { version: 1, displayName: 'X', email })
          .then((r) => r.status),
      ),
    );
    expect(results).toEqual([400, 400]);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });
});

describe('last active Owner (fresh PostgreSQL database)', () => {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  const { insideLockedTransaction } = interleavings(() => app);

  beforeAll(async () => {
    db = await createScratchDatabase('lastowner');
    app = await startApp(testConfig({ DATABASE_URL: db.url, LOGIN_RATE_LIMIT_PER_IP: '10000' }));
    prisma = app.get(PrismaService);
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  async function owners(): Promise<[Actor, Actor]> {
    const make = async () => {
      const user = await createTestUser(app);
      await grantRole(app, user.id, 'OWNER');
      return { user, session: await signIn(app, user) };
    };
    return [await make(), await make()];
  }

  const activeOwners = () =>
    prisma.userRoleGrant.count({
      where: { revokedAt: null, role: { key: 'OWNER' }, user: { status: 'ACTIVE' } },
    });

  it('the only two Owners deactivating each other: exactly one remains', async () => {
    const [a, b] = await owners();
    let second: Promise<request.Response> | undefined;
    insideLockedTransaction(async () => {
      second = authed(app, b)
        .post(`/users/${a.user.id}/deactivate`, { reason: 'Mutual' })
        .then((r) => r);
      expect(await settlesWithin(second, 300)).toBe(false);
    });
    await authed(app, a).post(`/users/${b.user.id}/deactivate`, { reason: 'Mutual' }).expect(200);
    // B was signed out and lost the Owner role before its request could take the lock.
    expect((await second)?.status).toBe(401);
    expect(await activeOwners()).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).status).toBe(
      'ACTIVE',
    );
  });

  it('deactivating one Owner while the other revokes their Owner role: never zero Owners', async () => {
    const before = await activeOwners();
    const [a, b] = await owners();
    const aGrant = await prisma.userRoleGrant.findFirstOrThrow({
      where: { userId: a.user.id, revokedAt: null },
    });
    let second: Promise<request.Response> | undefined;
    insideLockedTransaction(async () => {
      second = authed(app, b)
        .post(`/access/grants/${aGrant.id}/revoke`, { reason: 'Race' })
        .then((r) => r);
      expect(await settlesWithin(second, 300)).toBe(false);
    });
    await authed(app, a).post(`/users/${b.user.id}/deactivate`, { reason: 'Race' }).expect(200);
    expect((await second)?.status).toBe(401);
    expect(await activeOwners()).toBe(before + 1);
  });

  it('with one Owner left, nothing through the API or the database can remove them', async () => {
    // Make exactly one active Owner remain.
    const remaining = await prisma.userRoleGrant.findMany({
      where: { revokedAt: null, role: { key: 'OWNER' }, user: { status: 'ACTIVE' } },
      select: { userId: true },
    });
    const keep = remaining[0]?.userId ?? '';
    for (const r of remaining.slice(1)) {
      await prisma.userRoleGrant.updateMany({
        where: { userId: r.userId, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
    }
    expect(await activeOwners()).toBe(1);
    const last = await prisma.user.findUniqueOrThrow({ where: { id: keep } });
    // Self-deactivation is refused by the API…
    const user = { id: keep, email: last.email, password: TEST_PASSWORD };
    const self = await authed(app, { user, session: await signIn(app, user) }).post(
      `/users/${keep}/deactivate`,
      { reason: 'Leaving' },
    );
    expect(self.status).toBe(403);
    // …and the database refuses it whatever the code path.
    await expect(
      prisma.user.update({ where: { id: keep }, data: { status: 'DEACTIVATED' } }),
    ).rejects.toThrow(/last active Owner/);
    expect(await activeOwners()).toBe(1);
  });
});
