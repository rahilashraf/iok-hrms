import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';

/**
 * Client-IP trust boundary at the API (Batch 10). In production the API sits behind the web
 * app's forwarder only (`TRUST_PROXY_HOPS=1`), which sends at most one validated address.
 * These tests drive the API directly with hostile X-Forwarded-For values and check the two
 * things the address decides: the per-IP sign-in limit and the recorded audit address.
 */
async function failedLogin(app: INestApplication, forwardedFor?: string) {
  const correlationId = `client-ip-${randomUUID()}`;
  let req = request(httpServer(app))
    .post('/api/v1/auth/login')
    .set('x-correlation-id', correlationId)
    .send({ email: `nobody.${randomUUID()}@example.test`, password: 'Not-The-Password-1' });
  if (forwardedFor !== undefined) req = req.set('x-forwarded-for', forwardedFor);
  const res = await req;
  return { status: res.status, correlationId };
}

async function recordedIp(app: INestApplication, correlationId: string) {
  const rows = await app.get(PrismaService).$queryRaw<{ ip: string | null }[]>`
    SELECT host(ip_address) AS ip FROM audit_events WHERE correlation_id = ${correlationId}`;
  return rows[0]?.ip ?? null;
}

const LOOPBACK = ['127.0.0.1', '::1'];

describe('client IP trust boundary (PostgreSQL)', () => {
  describe('TRUST_PROXY_HOPS=0 (no proxy trusted)', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await startApp(
        testConfig({
          TRUST_PROXY_HOPS: '0',
          LOGIN_RATE_LIMIT_PER_IP: '3',
          LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        }),
      );
    });
    afterAll(async () => {
      await app.close();
    });

    it('ignores X-Forwarded-For entirely: rotating forged addresses share one limit', async () => {
      const attempts = [];
      for (let i = 1; i <= 4; i += 1) attempts.push(await failedLogin(app, `198.51.100.${i}`));
      expect(attempts.map((a) => a.status)).toEqual([401, 401, 401, 429]);
      expect(LOOPBACK).toContain(await recordedIp(app, attempts[0]?.correlationId ?? ''));
    });
  });

  describe('TRUST_PROXY_HOPS=1 (behind the web forwarder, as in production)', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await startApp(
        testConfig({
          TRUST_PROXY_HOPS: '1',
          LOGIN_RATE_LIMIT_PER_IP: '3',
          LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        }),
      );
    });
    afterAll(async () => {
      await app.close();
    });

    it('uses the single address the forwarder sends', async () => {
      const attempt = await failedLogin(app, '203.0.113.9');
      expect(attempt.status).toBe(401);
      expect(await recordedIp(app, attempt.correlationId)).toBe('203.0.113.9');
    });

    it('trusts only the last entry of a longer chain (the one the forwarder controls)', async () => {
      const attempt = await failedLogin(app, '6.6.6.6, 203.0.113.10');
      expect(await recordedIp(app, attempt.correlationId)).toBe('203.0.113.10');
    });

    it('fails safe on malformed values: no invented address, one shared limit', async () => {
      const malformed = ['not-an-ip', '203.0.113.5:443', '999.1.1.1', 'unknown'];
      const attempts = [];
      for (const value of malformed) attempts.push(await failedLogin(app, value));
      // Malformed values fall back to the socket peer: they share its bucket (3 per window).
      expect(attempts.map((a) => a.status)).toEqual([401, 401, 401, 429]);
      expect(LOOPBACK).toContain(await recordedIp(app, attempts[0]?.correlationId ?? ''));
      for (const attempt of attempts) {
        const ip = await recordedIp(app, attempt.correlationId);
        expect(ip === null || LOOPBACK.includes(ip)).toBe(true);
      }
    });

    it('limits per address: one address cannot exceed its own limit', async () => {
      const results = [];
      for (let i = 0; i < 4; i += 1) results.push((await failedLogin(app, '192.0.2.77')).status);
      expect(results).toEqual([401, 401, 401, 429]);
      // A different (validated) address has its own bucket.
      expect((await failedLogin(app, '192.0.2.78')).status).toBe(401);
    });
  });
});
