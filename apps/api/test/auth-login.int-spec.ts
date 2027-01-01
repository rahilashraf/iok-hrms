import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import { authSessionResponseSchema, problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../src/auth/password/password-hasher.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import {
  createTestUser,
  sessionCookieFrom,
  signIn,
  TEST_PASSWORD,
  WRONG_PASSWORD,
} from './support/identity.js';

describe('POST /api/v1/auth/login', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await startApp(
      // SF-2 option A: the failed sign-in floor is off here, so the timing test below keeps
      // measuring the underlying per-path work (it would otherwise mostly measure the floor).
      // The floor is covered by auth-login-floor.int-spec.ts.
      // The lockout threshold is pinned at its default (5): the timing test relies on it.
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        LOGIN_FAILURE_MIN_MS: '0',
        LOGIN_LOCKOUT_THRESHOLD: '5',
      }),
    );
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const login = (body: object) => request(httpServer(app)).post('/api/v1/auth/login').send(body);

  describe('valid credentials', () => {
    it('creates a session, sets a secure HttpOnly cookie and returns a safe body', async () => {
      const user = await createTestUser(app, { displayName: 'Amina Test' });
      const res = await login({ email: user.email, password: user.password });

      expect(res.status).toBe(200);
      const body = authSessionResponseSchema.parse(res.body);
      expect(body.user).toEqual({ id: user.id, email: user.email, displayName: 'Amina Test' });

      const { header, pair } = sessionCookieFrom(res);
      const token = pair.split('=')[1] ?? '';
      expect(header).toMatch(/^iok_session=[A-Za-z0-9_-]{43};/);
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Path=/');
      expect(header).not.toMatch(/Domain=/i);
      expect(header).toMatch(/Expires=/);
      // The token travels only in the cookie: never in the body.
      expect(res.text).not.toContain(token);

      const sessions = await prisma.session.findMany({ where: { userId: user.id } });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.tokenHash).toHaveLength(32);
      expect(Buffer.from(sessions[0]?.tokenHash ?? []).toString('base64url')).not.toBe(token);
    });

    it('treats the email case-insensitively (citext)', async () => {
      const user = await createTestUser(app);
      const res = await login({ email: user.email.toUpperCase(), password: user.password });
      expect(res.status).toBe(200);
    });

    it('resets the failure counter and records the sign-in time', async () => {
      const user = await createTestUser(app);
      await login({ email: user.email, password: WRONG_PASSWORD });
      await signIn(app, user);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row.failedLoginCount).toBe(0);
      expect(row.lockedUntil).toBeNull();
      expect(row.lastLoginAt).toBeInstanceOf(Date);
    });

    it('audits the sign-in without secrets', async () => {
      const user = await createTestUser(app);
      const res = await login({ email: user.email, password: user.password });
      const { pair } = sessionCookieFrom(res);
      const sessionId = (res.body as { session: { id: string } }).session.id;

      const events = await prisma.auditEvent.findMany({
        where: { action: 'auth.login.succeeded', actorUserId: user.id },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actorType: 'USER',
        outcome: 'SUCCESS',
        source: 'API',
        subjectType: 'session',
        subjectId: sessionId,
      });
      expect(events[0]?.correlationId).toBe(res.headers['x-correlation-id']);
      const stored = JSON.stringify(events[0]);
      expect(stored).not.toContain(user.password);
      expect(stored).not.toContain(pair.split('=')[1]);
      expect(stored).not.toContain(user.email);
    });

    it('upgrades a hash made with older Argon2 parameters at sign-in', async () => {
      const weakHash = await hash(TEST_PASSWORD, {
        algorithm: 2,
        memoryCost: 4096,
        timeCost: 1,
        parallelism: 1,
      });
      const user = await createTestUser(app, { passwordHash: weakHash });
      await signIn(app, user);

      const credential = await prisma.passwordCredential.findUniqueOrThrow({
        where: { userId: user.id },
      });
      expect(credential.passwordHash).not.toBe(weakHash);
      expect(credential.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      expect(app.get(PasswordHasher).needsRehash(credential.passwordHash)).toBe(false);
      // The upgraded hash still matches the same password.
      await signIn(app, user);
      const event = await prisma.auditEvent.findFirst({
        where: { action: 'auth.login.succeeded', actorUserId: user.id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(event?.details).toEqual({ parametersUpgraded: true });
    });

    it('replaces, rather than reuses, a session presented at sign-in (no fixation)', async () => {
      const user = await createTestUser(app);
      const first = await signIn(app, user);
      const res = await request(httpServer(app))
        .post('/api/v1/auth/login')
        .set('cookie', first.cookie)
        .send({ email: user.email, password: user.password });
      const second = sessionCookieFrom(res).pair;

      expect(second).not.toBe(first.cookie);
      await request(httpServer(app)).get('/api/v1/auth/me').set('cookie', first.cookie).expect(401);
      await request(httpServer(app)).get('/api/v1/auth/me').set('cookie', second).expect(200);
      const old = await prisma.session.findUniqueOrThrow({ where: { id: first.body.session.id } });
      expect(old.revokedReason).toBe('SUPERSEDED');
    });
  });

  describe('failures are indistinguishable', () => {
    async function failure(body: object) {
      const res = await login(body);
      const problem = problemDetailsSchema.parse(JSON.parse(res.text));
      expect(res.headers['set-cookie']).toBeUndefined();
      // Everything except the per-request correlation ID must be identical.
      const { correlationId, ...rest } = problem;
      expect(correlationId).toBe(res.headers['x-correlation-id']);
      return { status: res.status, rest };
    }

    it('gives the same response for unknown emails, wrong passwords and unusable accounts', async () => {
      const active = await createTestUser(app);
      const invited = await createTestUser(app, { status: 'INVITED' });
      const deactivated = await createTestUser(app, { status: 'DEACTIVATED' });
      const resetRequired = await createTestUser(app, { credentialState: 'RESET_REQUIRED' });
      const noCredential = await createTestUser(app, { withCredential: false });

      const results = await Promise.all([
        failure({ email: 'nobody.at.all@example.test', password: TEST_PASSWORD }),
        failure({ email: active.email, password: WRONG_PASSWORD }),
        failure({ email: invited.email, password: invited.password }),
        failure({ email: deactivated.email, password: deactivated.password }),
        failure({ email: resetRequired.email, password: resetRequired.password }),
        failure({ email: noCredential.email, password: TEST_PASSWORD }),
      ]);

      for (const result of results) expect(result).toEqual(results[0]);
      expect(results[0]).toEqual({
        status: 401,
        rest: {
          type: 'urn:iok-hrms:problem:invalid-credentials',
          title: 'Sign-in failed',
          status: 401,
          code: 'INVALID_CREDENTIALS',
          detail:
            'The email or password is incorrect, or the account is temporarily locked. Please try again later.',
          instance: '/api/v1/auth/login',
        },
      });
    });

    it('takes comparable time for unknown accounts and wrong passwords', async () => {
      // SF-2 (docs/phase-1/SF-2-LOGIN-TIMING.md): 15 interleaved samples per path after an
      // untimed warm-up, so a single runner stall cannot move a median. Each account takes at
      // most 5 wrong passwords (the lockout threshold), so every sample runs the real
      // wrong-password path, including the attempt that locks the account.
      const accounts = [
        await createTestUser(app),
        await createTestUser(app),
        await createTestUser(app),
      ];
      const warmUp = await createTestUser(app);
      const time = async (body: object) => {
        const started = performance.now();
        const res = await login(body);
        const elapsed = performance.now() - started;
        // A sample that is not the ordinary refusal (e.g. 429) would measure a different path.
        expect(res.status).toBe(401);
        expect(res.body).toMatchObject({ code: 'INVALID_CREDENTIALS' });
        return elapsed;
      };
      const median = (values: number[]) =>
        values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

      await time({ email: `ghost.warm.${randomUUID()}@example.test`, password: WRONG_PASSWORD });
      await time({ email: warmUp.email, password: WRONG_PASSWORD });

      const unknown: number[] = [];
      const wrong: number[] = [];
      for (let i = 0; i < 15; i++) {
        const sampleUnknown = async () =>
          unknown.push(
            await time({
              email: `ghost.${i}.${randomUUID()}@example.test`,
              password: WRONG_PASSWORD,
            }),
          );
        const sampleWrong = async () =>
          wrong.push(
            await time({ email: accounts[Math.floor(i / 5)]?.email, password: WRONG_PASSWORD }),
          );
        // Alternate which path goes first, so neither is systematically measured first.
        if (i % 2 === 0) {
          await sampleUnknown();
          await sampleWrong();
        } else {
          await sampleWrong();
          await sampleUnknown();
        }
      }
      // Every wrong-password sample was claimed and counted (none took the locked path): each
      // account has exactly 5 failures and the 5th locked it.
      for (const account of accounts) {
        const row = await prisma.user.findUniqueOrThrow({ where: { id: account.id } });
        expect(row.failedLoginCount).toBe(5);
        expect(row.lockedUntil).not.toBeNull();
      }
      const ratio = median(unknown) / median(wrong);
      // Both paths run one Argon2 verification with the same parameters; the wrong-password path
      // also claims the attempt (one UPDATE), so the ratio sits a little below 1. The bounds are
      // unchanged.
      expect(ratio).toBeGreaterThan(0.33);
      expect(ratio).toBeLessThan(3);
    });

    it('runs exactly one Argon2 verification on every failure path', async () => {
      // SF-2: the deterministic counterpart of the timing test. `verifyDummy` verifies through
      // `verify`, so one call here is one Argon2 verification whichever path is taken.
      const hasher = app.get(PasswordHasher);
      const verify = vi.spyOn(hasher, 'verify');
      try {
        const active = await createTestUser(app);
        const invited = await createTestUser(app, { status: 'INVITED' });
        const resetRequired = await createTestUser(app, { credentialState: 'RESET_REQUIRED' });
        const noCredential = await createTestUser(app, { withCredential: false });
        const locked = await createTestUser(app);
        for (let i = 0; i < 5; i++) {
          await login({ email: locked.email, password: WRONG_PASSWORD });
        }
        const cases: [string, object][] = [
          [
            'unknown account',
            { email: `ghost.${randomUUID()}@example.test`, password: WRONG_PASSWORD },
          ],
          ['wrong password', { email: active.email, password: WRONG_PASSWORD }],
          ['invited account', { email: invited.email, password: invited.password }],
          [
            'password reset required',
            { email: resetRequired.email, password: resetRequired.password },
          ],
          ['no credential', { email: noCredential.email, password: TEST_PASSWORD }],
          ['locked account', { email: locked.email, password: locked.password }],
        ];
        for (const [name, body] of cases) {
          verify.mockClear();
          const res = await login(body);
          expect(res.status, name).toBe(401);
          expect(verify, name).toHaveBeenCalledTimes(1);
          await expect(verify.mock.results[0]?.value, name).resolves.toBe(false);
        }
      } finally {
        verify.mockRestore();
      }
    });

    it('audits failures without the attempted email or password', async () => {
      const ghostEmail = `ghost.audit.${Date.now()}@example.test`;
      const res = await login({ email: ghostEmail, password: 'Typed-Into-Wrong-Box-1' });
      const event = await prisma.auditEvent.findFirst({
        where: { correlationId: res.headers['x-correlation-id'] as string },
      });
      expect(event).toMatchObject({
        action: 'auth.login.failed',
        outcome: 'FAILURE',
        actorType: 'SYSTEM',
        details: { reason: 'unknown_account' },
      });
      expect(JSON.stringify(event)).not.toContain(ghostEmail);
      expect(JSON.stringify(event)).not.toContain('Typed-Into-Wrong-Box-1');
    });
  });

  describe('request validation and login CSRF', () => {
    it.each([
      [{}, ['email', 'password']],
      [{ email: 'not-an-email', password: 'x' }, ['email']],
      [{ email: 'a@example.test', password: '' }, ['password']],
      [{ email: 'a@example.test', password: 'x'.repeat(129) }, ['password']],
      [{ email: 'a@example.test', password: 'x', remember: true }, ['']],
    ])('rejects malformed bodies %#', async (body, paths) => {
      const res = await login(body);
      const problem = problemDetailsSchema.parse(JSON.parse(res.text));
      expect(problem.code).toBe('VALIDATION_FAILED');
      expect((problem.errors ?? []).map((e) => e.path).sort()).toEqual(paths.sort());
      expect(res.text).not.toContain('x'.repeat(129));
    });

    it('rejects sign-in from a foreign Origin (login CSRF)', async () => {
      const user = await createTestUser(app);
      const res = await login({ email: user.email, password: user.password })
        .set('origin', 'https://evil.example')
        .set('sec-fetch-site', 'cross-site');
      expect(res.status).toBe(403);
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('CSRF_REJECTED');
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('rejects a cross-site HTML form post (not JSON)', async () => {
      const user = await createTestUser(app);
      const res = await request(httpServer(app))
        .post('/api/v1/auth/login')
        .type('form')
        .send(
          `email=${encodeURIComponent(user.email)}&password=${encodeURIComponent(user.password)}`,
        );
      expect(res.status).toBe(400);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('accepts sign-in from the configured app origin', async () => {
      const user = await createTestUser(app);
      await login({ email: user.email, password: user.password })
        .set('origin', 'http://localhost:3000')
        .set('sec-fetch-site', 'same-origin')
        .expect(200);
    });
  });
});

describe('session cookie in production mode', () => {
  it('uses the __Host- prefix with Secure, HttpOnly, SameSite=Lax, Path=/ and no Domain', async () => {
    const app = await startApp(
      testConfig({
        NODE_ENV: 'production',
        ALLOWED_ORIGINS: 'https://hrms.example.org',
        APP_PUBLIC_URL: 'https://hrms.example.org',
        TRUST_PROXY_HOPS: '1',
        // Production refuses the published synthetic test key.
        MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        // ...and the published synthetic kiosk PIN pepper (Batch 4.2).
        KIOSK_PIN_PEPPER: randomBytes(32).toString('base64'),
      }),
    );
    try {
      const user = await createTestUser(app);
      const res = await request(httpServer(app))
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password })
        .expect(200);
      const { header } = sessionCookieFrom(res);
      expect(header).toMatch(/^__Host-iok_session=[A-Za-z0-9_-]{43};/);
      expect(header).toContain('Secure');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Path=/');
      expect(header).not.toMatch(/Domain=/i);
    } finally {
      await app.close();
    }
  });
});
