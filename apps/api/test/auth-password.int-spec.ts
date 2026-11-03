import type { INestApplication } from '@nestjs/common';
import { authSessionResponseSchema, problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import {
  createTestUser,
  OTHER_PASSWORD,
  type SignedIn,
  sessionCookieFrom,
  signIn,
  WRONG_PASSWORD,
} from './support/identity.js';

describe('POST /api/v1/auth/password/change', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const change = (session: SignedIn, body: object) =>
    request(httpServer(app))
      .post('/api/v1/auth/password/change')
      .set('cookie', session.cookie)
      .set('x-csrf-token', session.csrfToken)
      .send(body);
  const me = (cookie: string) =>
    request(httpServer(app)).get('/api/v1/auth/me').set('cookie', cookie);

  it('changes the password, revokes other sessions and rotates the current one', async () => {
    const user = await createTestUser(app, { displayName: 'Yusuf Test' });
    const current = await signIn(app, user);
    const otherDevice = await signIn(app, user);
    const before = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

    const res = await change(current, {
      currentPassword: user.password,
      newPassword: OTHER_PASSWORD,
    }).expect(200);

    const body = authSessionResponseSchema.parse(res.body);
    const rotated = sessionCookieFrom(res).pair;
    expect(rotated).not.toBe(current.cookie);
    expect(body.session.id).not.toBe(current.body.session.id);
    expect(body.csrfToken).not.toBe(current.csrfToken);

    // Old cookie on this device, and every other device, are signed out.
    await me(current.cookie).expect(401);
    await me(otherDevice.cookie).expect(401);
    await me(rotated).expect(200);

    // Only the new password works.
    await request(httpServer(app))
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: user.password })
      .expect(401);
    await signIn(app, { email: user.email, password: OTHER_PASSWORD });

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.version).toBe(before.version + 1);
    const revoked = await prisma.session.findMany({
      where: { id: { in: [current.body.session.id, otherDevice.body.session.id] } },
    });
    expect(revoked.map((s) => s.revokedReason)).toEqual(['PASSWORD_CHANGED', 'PASSWORD_CHANGED']);

    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'auth.password.changed', subjectId: user.id },
    });
    expect(event.details).toEqual({ revokedOthers: 1, rotatedCurrent: true });
    expect(JSON.stringify(event)).not.toContain(OTHER_PASSWORD);
    expect(JSON.stringify(event)).not.toContain(user.password);
  });

  it('requires the correct current password', async () => {
    const user = await createTestUser(app);
    const session = await signIn(app, user);
    const res = await change(session, {
      currentPassword: WRONG_PASSWORD,
      newPassword: OTHER_PASSWORD,
    });
    expect(res.status).toBe(400);
    const problem = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(problem.errors).toEqual([
      expect.objectContaining({ path: 'currentPassword', code: 'incorrect' }),
    ]);
    await me(session.cookie).expect(200); // nothing changed
    expect(
      await prisma.auditEvent.count({
        where: { action: 'auth.password.change_failed', subjectId: user.id },
      }),
    ).toBe(1);
  });

  it.each([
    ['too short', 'Short-1'],
    ['common', 'Password123456'],
    ['contains the name', 'Mariam-loves-tea-2026'],
    ['same as current', null],
  ])('rejects a new password that is %s', async (_label, candidate) => {
    const user = await createTestUser(app, { displayName: 'Mariam Test' });
    const session = await signIn(app, user);
    const res = await change(session, {
      currentPassword: user.password,
      newPassword: candidate ?? user.password,
    });
    expect(res.status).toBe(400);
    const problem = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(problem.code).toBe('VALIDATION_FAILED');
    expect(problem.errors?.every((e) => e.path === 'newPassword')).toBe(true);
    if (candidate) expect(res.text).not.toContain(candidate);
    await me(session.cookie).expect(200);
  });

  it('requires a session and a CSRF token', async () => {
    const user = await createTestUser(app);
    const session = await signIn(app, user);
    const body = { currentPassword: user.password, newPassword: OTHER_PASSWORD };
    await request(httpServer(app)).post('/api/v1/auth/password/change').send(body).expect(401);
    await request(httpServer(app))
      .post('/api/v1/auth/password/change')
      .set('cookie', session.cookie)
      .send(body)
      .expect(403);
  });

  it('limits repeated attempts per user', async () => {
    const user = await createTestUser(app);
    const session = await signIn(app, user);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await change(session, {
        currentPassword: `wrong-${i}-password`,
        newPassword: OTHER_PASSWORD,
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });
});
