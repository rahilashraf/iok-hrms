import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { createTestUser, signIn, type TestUser, WRONG_PASSWORD } from './support/identity.js';

const WRONG = WRONG_PASSWORD;

describe('sign-in lockout (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const clock = new ManualClock();

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_LOCKOUT_THRESHOLD: '3',
        LOGIN_LOCKOUT_BASE_SECONDS: '60',
        LOGIN_LOCKOUT_MAX_SECONDS: '240',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const attempt = (user: Pick<TestUser, 'email'>, password: string) =>
    request(httpServer(app)).post('/api/v1/auth/login').send({ email: user.email, password });

  async function failTimes(user: TestUser, times: number) {
    for (let i = 0; i < times; i++) expect((await attempt(user, WRONG)).status).toBe(401);
  }

  async function lockState(user: TestUser) {
    return prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { failedLoginCount: true, lockedUntil: true },
    });
  }

  it('locks temporarily after the threshold, even for the correct password', async () => {
    const user = await createTestUser(app);
    await failTimes(user, 3);

    const state = await lockState(user);
    expect(state.failedLoginCount).toBe(3);
    expect(state.lockedUntil?.getTime()).toBe(clock.nowMs() + 60_000);

    const res = await attempt(user, user.password);
    expect(res.status).toBe(401);
    // The same generic message as any other failure: lockout does not reveal the account.
    expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('INVALID_CREDENTIALS');
  });

  it('expires the lockout; a correct password then signs in and resets the counter', async () => {
    const user = await createTestUser(app);
    await failTimes(user, 3);
    clock.advance(60_000);
    await signIn(app, user);
    expect(await lockState(user)).toEqual({ failedLoginCount: 0, lockedUntil: null });
  });

  it('doubles the lockout after each further failure, up to the cap (never permanent)', async () => {
    const user = await createTestUser(app);
    await failTimes(user, 3); // 60 s
    const durations: number[] = [];
    for (let round = 0; round < 4; round++) {
      const { lockedUntil } = await lockState(user);
      const lockedFor = (lockedUntil?.getTime() ?? 0) - clock.nowMs();
      durations.push(lockedFor / 1000);
      clock.advance(lockedFor);
      await failTimes(user, 1); // one more wrong guess after expiry re-locks, longer
    }
    expect(durations).toEqual([60, 120, 240, 240]);

    // Still temporary: after the capped lock, the right password works.
    const { lockedUntil } = await lockState(user);
    clock.advance((lockedUntil?.getTime() ?? 0) - clock.nowMs());
    await signIn(app, user);
  });

  it('audits failures, the lockout, and blocked attempts (throttled)', async () => {
    const user = await createTestUser(app);
    await failTimes(user, 3);
    for (let i = 0; i < 4; i++) await attempt(user, WRONG); // blocked while locked

    const events = await prisma.auditEvent.findMany({
      where: { subjectId: user.id },
      orderBy: { occurredAt: 'asc' },
      select: { action: true, outcome: true, details: true },
    });
    expect(events.filter((e) => e.action === 'auth.login.failed')).toHaveLength(3);
    expect(events.filter((e) => e.action === 'auth.login.locked')).toEqual([
      {
        action: 'auth.login.locked',
        outcome: 'DENIED',
        details: { consecutiveFailures: 3, lockedSeconds: 60 },
      },
    ]);
    expect(events.filter((e) => e.action === 'auth.login.blocked')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(WRONG);
  });

  it('cannot be bypassed by concurrent attempts: at most `threshold` passwords are checked', async () => {
    const user = await createTestUser(app);
    const results = await Promise.all(Array.from({ length: 20 }, () => attempt(user, WRONG)));
    expect(results.every((res) => res.status === 401)).toBe(true);

    expect((await lockState(user)).failedLoginCount).toBe(3);
    // Exactly three password verifications failed; the other 17 were refused before hashing.
    expect(
      await prisma.auditEvent.count({
        where: { subjectId: user.id, action: 'auth.login.failed' },
      }),
    ).toBe(3);
  });

  it('a correct password among concurrent wrong ones never exceeds the threshold either', async () => {
    const user = await createTestUser(app);
    await Promise.all([
      ...Array.from({ length: 10 }, () => attempt(user, WRONG)),
      attempt(user, user.password),
    ]);
    const { failedLoginCount } = await lockState(user);
    expect(failedLoginCount).toBeLessThanOrEqual(3);
  });
});

describe('sign-in rate limits', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('limits attempts per account identically for existing and unknown emails', async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '2', LOGIN_RATE_LIMIT_PER_IP: '1000' }),
      { clock: new ManualClock() },
    );
    const existing = await createTestUser(app);
    const statusesFor = async (email: string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await request(httpServer(app!))
          .post('/api/v1/auth/login')
          .send({ email, password: WRONG });
        statuses.push(res.status);
        if (res.status === 429) expect(res.headers['retry-after']).toBe('900');
      }
      return statuses;
    };
    expect(await statusesFor(existing.email)).toEqual([401, 401, 429]);
    expect(await statusesFor('nobody.here@example.test')).toEqual([401, 401, 429]);
    // Email normalisation: case and spacing do not create a fresh bucket.
    expect(await statusesFor(` ${existing.email.toUpperCase()} `)).toEqual([429, 429, 429]);
  });

  it('limits attempts per client IP across accounts', async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_IP: '3', LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000' }),
      { clock: new ManualClock() },
    );
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await request(httpServer(app))
        .post('/api/v1/auth/login')
        .send({ email: `spray.${i}@example.test`, password: WRONG });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
  });
});
