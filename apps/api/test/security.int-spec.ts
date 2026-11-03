import type { INestApplication } from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { httpServer, startApp, testConfig } from './helpers.js';

describe('HTTP security controls', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe('security headers', () => {
    it('applies strict headers to every response, including errors', async () => {
      app = await startApp(testConfig({ RATE_LIMIT_ENABLED: 'false' }));
      for (const path of ['/api/v1/health/live', '/api/v1/missing', '/missing']) {
        const res = await request(httpServer(app)).get(path);
        expect(res.headers['content-security-policy']).toBe(
          "default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'",
        );
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['x-powered-by']).toBeUndefined();
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      }
    });

    it('omits HSTS by default outside production', async () => {
      app = await startApp(testConfig());
      const res = await request(httpServer(app)).get('/api/v1/health/live');
      expect(res.headers['strict-transport-security']).toBeUndefined();
    });

    it('sends HSTS when enabled', async () => {
      app = await startApp(testConfig({ HTTP_HSTS_ENABLED: 'true' }));
      const res = await request(httpServer(app)).get('/api/v1/health/live');
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    });
  });

  describe('rate limiting', () => {
    const limited = (overrides: NodeJS.ProcessEnv = {}) =>
      testConfig({ RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW_MS: '60000', ...overrides });

    it('returns 429 RATE_LIMITED with Retry-After once the limit is exceeded', async () => {
      app = await startApp(limited(), { clock: new ManualClock() });
      const server = httpServer(app);

      for (let i = 1; i <= 3; i++) {
        const res = await request(server).get('/api/v1/anything');
        expect(res.status).toBe(404);
        expect(res.headers['ratelimit-limit']).toBe('3');
        expect(res.headers['ratelimit-remaining']).toBe(String(3 - i));
      }

      const blocked = await request(server).get('/api/v1/anything');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBe('60');
      const problem = problemDetailsSchema.parse(JSON.parse(blocked.text));
      expect(problem.code).toBe('RATE_LIMITED');
      expect(problem.correlationId).toBe(blocked.headers['x-correlation-id']);
    });

    it('opens a new window after the window elapses', async () => {
      const clock = new ManualClock();
      app = await startApp(limited(), { clock });
      const server = httpServer(app);

      for (let i = 0; i < 4; i++) await request(server).get('/api/v1/anything');
      expect((await request(server).get('/api/v1/anything')).status).toBe(429);

      clock.advance(60_000);
      expect((await request(server).get('/api/v1/anything')).status).toBe(404);
    });

    it('never limits platform health checks', async () => {
      app = await startApp(limited(), { clock: new ManualClock() });
      const server = httpServer(app);
      for (let i = 0; i < 10; i++) {
        expect((await request(server).get('/api/v1/health/live')).status).toBe(200);
      }
    });

    it('can be disabled by configuration', async () => {
      app = await startApp(limited({ RATE_LIMIT_ENABLED: 'false' }));
      const server = httpServer(app);
      for (let i = 0; i < 6; i++) {
        const res = await request(server).get('/api/v1/anything');
        expect(res.status).toBe(404);
        expect(res.headers['ratelimit-limit']).toBeUndefined();
      }
    });
  });

  describe('trusted proxy handling', () => {
    it('ignores X-Forwarded-For when no proxy is trusted (clients cannot dodge limits)', async () => {
      app = await startApp(testConfig({ RATE_LIMIT_MAX: '2', TRUST_PROXY_HOPS: '0' }), {
        clock: new ManualClock(),
      });
      const server = httpServer(app);
      const statuses = [];
      for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
        statuses.push((await request(server).get('/api/v1/x').set('x-forwarded-for', ip)).status);
      }
      expect(statuses).toEqual([404, 404, 429]);
    });

    it('uses the client address from the trusted proxy when TRUST_PROXY_HOPS=1', async () => {
      app = await startApp(testConfig({ RATE_LIMIT_MAX: '2', TRUST_PROXY_HOPS: '1' }), {
        clock: new ManualClock(),
      });
      const server = httpServer(app);
      const statuses = [];
      for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
        statuses.push((await request(server).get('/api/v1/x').set('x-forwarded-for', ip)).status);
      }
      expect(statuses).toEqual([404, 404, 404]);

      // Only the nearest hop is trusted: a spoofed left-most entry does not change the key.
      const spoofed = [];
      for (const spoof of ['198.51.100.7', '198.51.100.8']) {
        spoofed.push(
          (await request(server).get('/api/v1/x').set('x-forwarded-for', `${spoof}, 203.0.113.9`))
            .status,
        );
      }
      expect(spoofed).toEqual([404, 404]);
      expect(
        (await request(server).get('/api/v1/x').set('x-forwarded-for', '203.0.113.9')).status,
      ).toBe(429);
    });
  });
});
