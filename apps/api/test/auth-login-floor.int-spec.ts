import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LoginFailureFloor } from '../src/auth/login-failure-floor.js';
import { PasswordHasher } from '../src/auth/password/password-hasher.js';
import { APP_CONFIG, type AppConfig } from '../src/config/app-config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { grantRole } from './support/access.js';
import { createTestUser, TEST_PASSWORD, WRONG_PASSWORD } from './support/identity.js';

/**
 * SF-2 option A (docs/phase-1/SF-2-RESIDUAL-TIMING-AND-STARTUP-HASH.md §7): every refused
 * password sign-in responds no sooner than LOGIN_FAILURE_MIN_MS after it started; successful
 * sign-ins, MFA challenges and 429 responses are not held.
 *
 * Elapsed times are measured by the client, which starts before and finishes after the server,
 * so "elapsed >= floor" is a safe lower bound on any machine.
 */

type Body = { email: string; password: string };

/**
 * Headers that differ per response whatever the account: the date, the correlation ID (and the
 * ETag of a body that carries it), and the global per-IP limiter's remaining count and reset.
 */
const PER_RESPONSE_HEADERS = [
  'date',
  'x-correlation-id',
  'etag',
  'ratelimit-remaining',
  'ratelimit-reset',
];

function stableHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !PER_RESPONSE_HEADERS.includes(name)),
  );
}

async function timed(app: INestApplication, body: Body) {
  const started = performance.now();
  const res = await request(httpServer(app)).post('/api/v1/auth/login').send(body);
  return { res, elapsed: performance.now() - started };
}

/** One account in each refusal state; `locked` is locked by five wrong passwords. */
async function refusalCases(app: INestApplication): Promise<[string, Body][]> {
  const active = await createTestUser(app);
  const invited = await createTestUser(app, { status: 'INVITED' });
  const deactivated = await createTestUser(app, { status: 'DEACTIVATED' });
  const resetRequired = await createTestUser(app, { credentialState: 'RESET_REQUIRED' });
  const noCredential = await createTestUser(app, { withCredential: false });
  const locked = await createTestUser(app);
  const lockedAt = await createTestUser(app);
  const server = httpServer(app);
  for (let i = 0; i < 5; i++) {
    await request(server)
      .post('/api/v1/auth/login')
      .send({ email: locked.email, password: WRONG_PASSWORD })
      .expect(401);
  }
  for (let i = 0; i < 4; i++) {
    await request(server)
      .post('/api/v1/auth/login')
      .send({ email: lockedAt.email, password: WRONG_PASSWORD })
      .expect(401);
  }
  return [
    ['unknown account', { email: `ghost.${randomUUID()}@example.test`, password: WRONG_PASSWORD }],
    ['wrong password', { email: active.email, password: WRONG_PASSWORD }],
    ['wrong password that sets the lock', { email: lockedAt.email, password: WRONG_PASSWORD }],
    ['locked account (right password)', { email: locked.email, password: locked.password }],
    ['invited account', { email: invited.email, password: invited.password }],
    ['deactivated account', { email: deactivated.email, password: deactivated.password }],
    ['password reset required', { email: resetRequired.email, password: resetRequired.password }],
    ['no password credential', { email: noCredential.email, password: TEST_PASSWORD }],
  ];
}

describe('failed sign-in response floor (SF-2 option A)', () => {
  const FLOOR_MS = 100;
  let app: INestApplication;
  let floor: LoginFailureFloor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_FAILURE_MIN_MS: String(FLOOR_MS),
        LOGIN_LOCKOUT_THRESHOLD: '5',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    // Listen once, so concurrent requests share one server instead of one listener each.
    await app.listen(0, '127.0.0.1');
    floor = app.get(LoginFailureFloor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('holds every refusal path until the floor, with identical status, body and headers', async () => {
    const cases = await refusalCases(app);
    const hold = vi.spyOn(floor, 'hold');
    const seen: { status: number; body: unknown; headers: Record<string, unknown> }[] = [];
    for (const [name, body] of cases) {
      hold.mockClear();
      const { res, elapsed } = await timed(app, body);
      expect(res.status, name).toBe(401);
      expect(hold, name).toHaveBeenCalledTimes(1);
      expect(elapsed, name).toBeGreaterThanOrEqual(FLOOR_MS);
      expect(res.headers['set-cookie'], name).toBeUndefined();
      const { correlationId, ...rest } = problemDetailsSchema.parse(JSON.parse(res.text));
      expect(correlationId).toBe(res.headers['x-correlation-id']);
      seen.push({ status: res.status, body: rest, headers: stableHeaders(res.headers) });
    }
    for (const result of seen) expect(result).toEqual(seen[0]);
    expect(seen[0]?.body).toMatchObject({ code: 'INVALID_CREDENTIALS', status: 401 });
  });

  it('holds the refusal when the account changes between verification and session issue', async () => {
    const user = await createTestUser(app);
    const prisma = app.get(PrismaService);
    const hasher = app.get(PasswordHasher);
    const original = hasher.verify.bind(hasher);
    vi.spyOn(hasher, 'verify').mockImplementationOnce(async (hash, password) => {
      const ok = await original(hash, password);
      await prisma.user.update({ where: { id: user.id }, data: { status: 'DEACTIVATED' } });
      return ok;
    });
    const hold = vi.spyOn(floor, 'hold');
    const { res, elapsed } = await timed(app, { email: user.email, password: user.password });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeGreaterThanOrEqual(FLOOR_MS);
  });

  it('does not hold a successful sign-in or an MFA challenge', async () => {
    const hold = vi.spyOn(floor, 'hold');
    const user = await createTestUser(app);
    expect((await timed(app, { email: user.email, password: user.password })).res.status).toBe(200);
    const owner = await createTestUser(app);
    await grantRole(app, owner.id, 'OWNER');
    const challenge = await timed(app, { email: owner.email, password: owner.password });
    expect(challenge.res.status, challenge.res.text).toBe(202);
    expect(hold).not.toHaveBeenCalled();
  });

  it('holds concurrent refusals independently', async () => {
    const active = await createTestUser(app);
    const bodies: Body[] = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? { email: `ghost.c${i}.${randomUUID()}@example.test`, password: WRONG_PASSWORD }
        : { email: active.email, password: WRONG_PASSWORD },
    );
    const results = await Promise.all(bodies.map((body) => timed(app, body)));
    for (const { res, elapsed } of results) {
      expect(res.status).toBe(401);
      expect(elapsed).toBeGreaterThanOrEqual(FLOOR_MS);
    }
    expect(floor.holdingCount).toBe(0);
  });
});

describe('failed sign-in floor and the rate limiter (SF-2 option A)', () => {
  const FLOOR_MS = 300;
  let app: INestApplication;
  let floor: LoginFailureFloor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_FAILURE_MIN_MS: String(FLOOR_MS),
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '3',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    // Listen once, so concurrent requests share one server instead of one listener each.
    await app.listen(0, '127.0.0.1');
    floor = app.get(LoginFailureFloor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('keeps the per-email limit and 429 unchanged, and does not hold 429', async () => {
    const existing = await createTestUser(app);
    const hold = vi.spyOn(floor, 'hold');
    const sequence = async (email: string) => {
      const out: { status: number; elapsed: number; retryAfter: unknown; body: unknown }[] = [];
      for (let i = 0; i < 5; i++) {
        const { res, elapsed } = await timed(app, { email, password: WRONG_PASSWORD });
        const { correlationId: _id, ...body } = problemDetailsSchema.parse(JSON.parse(res.text));
        out.push({ status: res.status, elapsed, retryAfter: res.headers['retry-after'], body });
      }
      return out;
    };
    const known = await sequence(existing.email);
    const unknown = await sequence(`ghost.rl.${randomUUID()}@example.test`);
    for (const runs of [known, unknown]) {
      expect(runs.map((r) => r.status)).toEqual([401, 401, 401, 429, 429]);
      for (const r of runs.slice(0, 3)) expect(r.elapsed).toBeGreaterThanOrEqual(FLOOR_MS);
      for (const r of runs.slice(3)) {
        expect(r.retryAfter).toBe('900');
        // Not held: far below the 300 ms floor (no Argon2, no database work either).
        expect(r.elapsed).toBeLessThan(FLOOR_MS / 2);
      }
    }
    // Six refusals were held; the four 429s were not.
    expect(hold).toHaveBeenCalledTimes(6);
    // 429 bodies are identical for existing and unknown emails.
    expect(known[3]?.body).toEqual(unknown[3]?.body);
    expect(known[3]?.body).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('counts concurrent attempts against the limit before any hold (exactly 3 admitted)', async () => {
    const existing = await createTestUser(app);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        timed(app, { email: existing.email, password: WRONG_PASSWORD }),
      ),
    );
    const statuses = results.map((r) => r.res.status).sort();
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429, 429, 429, 429, 429]);
    for (const r of results) {
      if (r.res.status === 401) expect(r.elapsed).toBeGreaterThanOrEqual(FLOOR_MS);
    }
  });
});

describe('failed sign-in floor at its default (300 ms)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // LOGIN_FAILURE_MIN_MS unset: the production default applies.
    app = await startApp(
      testConfig({
        LOGIN_FAILURE_MIN_MS: undefined,
        LOGIN_LOCKOUT_THRESHOLD: '5',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('is 300 ms and holds every refusal path at least that long', async () => {
    expect(app.get<AppConfig>(APP_CONFIG).auth.loginFailureMinMs).toBe(300);
    for (const [name, body] of await refusalCases(app)) {
      const { res, elapsed } = await timed(app, body);
      expect(res.status, name).toBe(401);
      expect(elapsed, name).toBeGreaterThanOrEqual(300);
    }
  });
});

describe('failed sign-in floor overrun logging', () => {
  const logs = new LogCapture();
  let app: INestApplication;

  beforeAll(async () => {
    // A 1 ms floor: every refusal overruns it, exercising the overrun report.
    app = await startApp(
      testConfig({
        LOG_LEVEL: 'debug',
        LOGIN_FAILURE_MIN_MS: '1',
        LOGIN_LOCKOUT_THRESHOLD: '5',
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
      { logDestination: logs },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports overruns without any email, password or account identifier', async () => {
    const cases = await refusalCases(app);
    const users = await app.get(PrismaService).user.findMany({
      where: { email: { in: cases.map(([, body]) => body.email) } },
      select: { id: true },
    });
    for (const [, body] of cases) await timed(app, body);
    const overrun = logs.entries.filter(
      (e) => typeof e.msg === 'string' && e.msg.includes('response floor'),
    );
    expect(overrun.every((e) => e.level === 'warn')).toBe(true);
    expect(overrun.length).toBeGreaterThanOrEqual(1);
    const text = logs.text();
    for (const [, body] of cases) {
      expect(text).not.toContain(body.email);
      expect(text).not.toContain(body.password);
    }
    expect(text).not.toContain(WRONG_PASSWORD);
    expect(text).not.toContain(TEST_PASSWORD);
    for (const user of users) expect(text).not.toContain(user.id);
    expect(app.get(LoginFailureFloor).overrunCount).toBeGreaterThanOrEqual(cases.length);
  });
});
