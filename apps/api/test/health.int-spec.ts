import type { INestApplication } from '@nestjs/common';
import { livenessResponseSchema, readinessResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpServer, startApp, testConfig } from './helpers.js';

describe('health endpoints (database available)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/v1/health/live returns 200 ok', async () => {
    const res = await request(httpServer(app)).get('/api/v1/health/live').expect(200);

    expect(livenessResponseSchema.parse(res.body)).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /api/v1/health/ready returns 200 with the database up', async () => {
    const res = await request(httpServer(app)).get('/api/v1/health/ready').expect(200);

    expect(readinessResponseSchema.parse(res.body)).toEqual({
      status: 'ok',
      checks: { database: 'up' },
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('does not advertise the framework', async () => {
    const res = await request(httpServer(app)).get('/api/v1/health/live');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('serves routes only under the versioned prefix', async () => {
    await request(httpServer(app)).get('/health/live').expect(404);
    await request(httpServer(app)).get('/api/v2/health/live').expect(404);
  });
});

describe('health endpoints (database unreachable)', () => {
  let app: INestApplication;
  const unreachableUrl = 'postgresql://iok:should-not-leak@127.0.0.1:1/iok_hrms_unreachable_test';

  beforeAll(async () => {
    app = await startApp(
      testConfig({ DATABASE_URL: unreachableUrl, DATABASE_HEALTH_TIMEOUT_MS: '500' }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('the API still starts and liveness stays ok', async () => {
    await request(httpServer(app)).get('/api/v1/health/live').expect(200);
  });

  it('readiness returns 503 without leaking connection details', async () => {
    const res = await request(httpServer(app)).get('/api/v1/health/ready').expect(503);

    expect(readinessResponseSchema.parse(res.body)).toEqual({
      status: 'unavailable',
      checks: { database: 'down' },
    });
    expect(res.text).not.toContain('should-not-leak');
    expect(res.text).not.toContain('127.0.0.1');
  });
});
