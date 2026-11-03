import type { INestApplication } from '@nestjs/common';
import {
  authSessionResponseSchema,
  problemDetailsSchema,
  revokeOtherSessionsResponseSchema,
  sessionListResponseSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { createTestUser, type SignedIn, signIn } from './support/identity.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('sessions (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const clock = new ManualClock();

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
      { clock },
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const server = () => httpServer(app);
  const me = (cookie: string) => request(server()).get('/api/v1/auth/me').set('cookie', cookie);
  const post = (path: string, session: SignedIn, csrf = session.csrfToken) =>
    request(server()).post(path).set('cookie', session.cookie).set('x-csrf-token', csrf);

  async function newSession() {
    const user = await createTestUser(app);
    return { user, session: await signIn(app, user) };
  }

  function expectUnauthenticated(res: request.Response) {
    expect(res.status).toBe(401);
    const problem = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(problem.code).toBe('UNAUTHENTICATED');
    expect(problem.detail).toBe('Sign in to continue.');
  }

  describe('GET /auth/me', () => {
    it('returns the safe user, session and CSRF token', async () => {
      const { user, session } = await newSession();
      const res = await me(session.cookie).expect(200);
      const body = authSessionResponseSchema.parse(res.body);
      expect(body.user).toEqual({
        id: user.id,
        email: user.email,
        displayName: 'Synthetic Test User',
      });
      expect(body.csrfToken).toBe(session.csrfToken);
      expect(body.session.id).toBe(session.body.session.id);
      // Nothing sensitive in the body.
      expect(res.text).not.toMatch(/token_?hash|password|failedLogin|lockedUntil/i);
    });

    it.each([
      ['no cookie', undefined],
      ['malformed cookie', 'iok_session=not-a-real-token'],
      ['unknown token', `iok_session=${'A'.repeat(43)}`],
    ])('rejects %s with 401', async (_label, cookie) => {
      const req = request(server()).get('/api/v1/auth/me');
      expectUnauthenticated(await (cookie ? req.set('cookie', cookie) : req));
    });

    it('clears the cookie when rejecting a presented session', async () => {
      const res = await me(`iok_session=${'B'.repeat(43)}`);
      expectUnauthenticated(res);
      expect(String(res.headers['set-cookie'])).toMatch(/iok_session=;.*Expires=Thu, 01 Jan 1970/);
    });
  });

  describe('expiry', () => {
    it('slides the idle timeout with activity, up to the absolute limit', async () => {
      const { session } = await newSession();
      const created = new Date(session.body.session.createdAt).getTime();
      expect(new Date(session.body.session.idleExpiresAt).getTime()).toBe(created + 30 * MINUTE);
      expect(new Date(session.body.session.absoluteExpiresAt).getTime()).toBe(created + 12 * HOUR);

      // Active every 20 minutes for 11h40: never idles out.
      for (let elapsed = 20; elapsed <= 700; elapsed += 20) {
        clock.advance(20 * MINUTE);
        await me(session.cookie).expect(200);
      }
      // Absolute limit: 12 hours after creation, regardless of activity.
      clock.advance(12 * HOUR - 700 * MINUTE - 1);
      await me(session.cookie).expect(200);
      clock.advance(1);
      expectUnauthenticated(await me(session.cookie));

      const row = await prisma.session.findUniqueOrThrow({
        where: { id: session.body.session.id },
      });
      expect(row.revokedReason).toBe('ABSOLUTE_TIMEOUT');
    });

    it('expires exactly at the idle boundary', async () => {
      const { session } = await newSession();
      clock.advance(30 * MINUTE - 1);
      await me(session.cookie).expect(200); // touch: idle now ends 30 min from here

      clock.advance(30 * MINUTE - 1);
      await me(session.cookie).expect(200);
      clock.advance(30 * MINUTE);
      expectUnauthenticated(await me(session.cookie));

      const row = await prisma.session.findUniqueOrThrow({
        where: { id: session.body.session.id },
      });
      expect(row.revokedReason).toBe('IDLE_TIMEOUT');
    });

    it('writes activity at most once per touch interval', async () => {
      const { session } = await newSession();
      const id = session.body.session.id;
      const before = await prisma.session.findUniqueOrThrow({ where: { id } });

      clock.advance(30_000);
      await me(session.cookie).expect(200);
      expect((await prisma.session.findUniqueOrThrow({ where: { id } })).lastSeenAt).toEqual(
        before.lastSeenAt,
      );

      clock.advance(30_000);
      await me(session.cookie).expect(200);
      expect((await prisma.session.findUniqueOrThrow({ where: { id } })).lastSeenAt.getTime()).toBe(
        before.lastSeenAt.getTime() + 60_000,
      );
    });

    it('audits an expiry once, however many requests see it', async () => {
      const { session } = await newSession();
      clock.advance(31 * MINUTE);
      await Promise.all([me(session.cookie), me(session.cookie), me(session.cookie)]);
      await me(session.cookie);
      const events = await prisma.auditEvent.findMany({
        where: { action: 'auth.session.expired', subjectId: session.body.session.id },
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.details).toMatchObject({ reason: 'IDLE_TIMEOUT' });
    });
  });

  describe('logout and revocation', () => {
    it('logout revokes the session, clears the cookie and blocks reuse', async () => {
      const { user, session } = await newSession();
      const res = await post('/api/v1/auth/logout', session).expect(204);
      expect(String(res.headers['set-cookie'])).toMatch(/iok_session=;/);
      expectUnauthenticated(await me(session.cookie));

      const row = await prisma.session.findUniqueOrThrow({
        where: { id: session.body.session.id },
      });
      expect(row.revokedReason).toBe('LOGOUT');
      expect(
        await prisma.auditEvent.count({
          where: { action: 'auth.logout.succeeded', actorUserId: user.id },
        }),
      ).toBe(1);
    });

    it('audits replay of a revoked session, throttled', async () => {
      const { session } = await newSession();
      await post('/api/v1/auth/logout', session).expect(204);
      for (let i = 0; i < 5; i++) expectUnauthenticated(await me(session.cookie));
      expect(
        await prisma.auditEvent.count({
          where: { action: 'auth.session.replay_rejected', subjectId: session.body.session.id },
        }),
      ).toBe(1);
    });

    it('lists only the caller’s active sessions, without secrets', async () => {
      const { user, session } = await newSession();
      const second = await signIn(app, user);
      await post('/api/v1/auth/logout', second).expect(204);
      const third = await signIn(app, user);
      const someoneElse = await newSession();

      const res = await request(server())
        .get('/api/v1/auth/sessions')
        .set('cookie', session.cookie)
        .expect(200);
      const body = sessionListResponseSchema.parse(res.body);
      expect(body.sessions.map((s) => s.id).sort()).toEqual(
        [session.body.session.id, third.body.session.id].sort(),
      );
      expect(body.sessions.find((s) => s.current)?.id).toBe(session.body.session.id);
      expect(
        body.sessions.every((s) => s.approximateIp === null || /x$|\/48$/.test(s.approximateIp)),
      ).toBe(true);
      expect(res.text).not.toContain(someoneElse.session.body.session.id);
      expect(res.text).not.toContain(session.cookie.split('=')[1]);
      expect(res.text).not.toMatch(/tokenHash|token_hash/);
    });

    it('revokes one of the caller’s other sessions', async () => {
      const { user, session } = await newSession();
      const other = await signIn(app, user);
      await request(server())
        .delete(`/api/v1/auth/sessions/${other.body.session.id}`)
        .set('cookie', session.cookie)
        .set('x-csrf-token', session.csrfToken)
        .expect(204);
      expectUnauthenticated(await me(other.cookie));
      await me(session.cookie).expect(200);
    });

    it('revoking the current session signs out and clears the cookie', async () => {
      const { session } = await newSession();
      const res = await request(server())
        .delete(`/api/v1/auth/sessions/${session.body.session.id}`)
        .set('cookie', session.cookie)
        .set('x-csrf-token', session.csrfToken)
        .expect(204);
      expect(String(res.headers['set-cookie'])).toMatch(/iok_session=;/);
      expectUnauthenticated(await me(session.cookie));
    });

    it('never revokes another person’s session (indistinguishable 404)', async () => {
      const attacker = await newSession();
      const victim = await newSession();
      for (const id of [victim.session.body.session.id, '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d']) {
        const res = await request(server())
          .delete(`/api/v1/auth/sessions/${id}`)
          .set('cookie', attacker.session.cookie)
          .set('x-csrf-token', attacker.session.csrfToken);
        expect(res.status).toBe(404);
        expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('NOT_FOUND');
      }
      await me(victim.session.cookie).expect(200);
    });

    it('revoke-others ends every other session and keeps the current one', async () => {
      const { user, session } = await newSession();
      const others = [await signIn(app, user), await signIn(app, user)];
      const res = await post('/api/v1/auth/sessions/revoke-others', session).expect(200);
      expect(revokeOtherSessionsResponseSchema.parse(res.body)).toEqual({ revokedCount: 2 });
      for (const other of others) expectUnauthenticated(await me(other.cookie));
      await me(session.cookie).expect(200);
    });
  });

  describe('account state', () => {
    it('deactivation invalidates existing sessions on the next request', async () => {
      const { user, session } = await newSession();
      await me(session.cookie).expect(200);
      await prisma.user.update({ where: { id: user.id }, data: { status: 'DEACTIVATED' } });

      expectUnauthenticated(await me(session.cookie));
      const row = await prisma.session.findUniqueOrThrow({
        where: { id: session.body.session.id },
      });
      expect(row.revokedReason).toBe('ACCOUNT_INACTIVE');
      // Reactivation does not resurrect the old session.
      await prisma.user.update({ where: { id: user.id }, data: { status: 'ACTIVE' } });
      expectUnauthenticated(await me(session.cookie));
    });

    it('an administrator-invalidated password (RESET_REQUIRED) also ends sessions', async () => {
      const { user, session } = await newSession();
      await prisma.user.update({
        where: { id: user.id },
        data: { credentialState: 'RESET_REQUIRED' },
      });
      expectUnauthenticated(await me(session.cookie));
    });
  });

  describe('CSRF on authenticated requests', () => {
    it.each([
      ['missing token', undefined],
      ['wrong token', 'not-the-right-token'],
    ])('rejects a state change with a %s', async (_label, csrf) => {
      const { session } = await newSession();
      const req = request(server()).post('/api/v1/auth/logout').set('cookie', session.cookie);
      const res = await (csrf ? req.set('x-csrf-token', csrf) : req);
      expect(res.status).toBe(403);
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('CSRF_REJECTED');
      await me(session.cookie).expect(200); // still signed in: nothing changed
    });

    it('rejects another session’s CSRF token', async () => {
      const mine = await newSession();
      const theirs = await newSession();
      await post('/api/v1/auth/logout', mine.session, theirs.session.csrfToken).expect(403);
    });

    it('rejects a cross-origin request even with a valid CSRF token', async () => {
      const { session } = await newSession();
      const res = await post('/api/v1/auth/logout', session)
        .set('origin', 'https://evil.example')
        .set('sec-fetch-site', 'cross-site');
      expect(res.status).toBe(403);
      await me(session.cookie).expect(200);
    });

    it('does not require a CSRF token for reads', async () => {
      const { session } = await newSession();
      await request(server())
        .get('/api/v1/auth/sessions')
        .set('cookie', session.cookie)
        .expect(200);
    });

    it('rotates the CSRF token with the session', async () => {
      const { user, session } = await newSession();
      const next = await signIn(app, user);
      expect(next.csrfToken).not.toBe(session.csrfToken);
    });
  });
});
