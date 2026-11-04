import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { ProbeModule } from './support/probe.module.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('correlation IDs and request logging', () => {
  let app: INestApplication;
  const logs = new LogCapture();

  beforeAll(async () => {
    app = await startApp(testConfig({ LOG_LEVEL: 'log' }), {
      extraModules: [ProbeModule],
      logDestination: logs,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  function requestLog(correlationId: string) {
    return logs.entries.find(
      (e) => e.event === 'http.request' && e.correlationId === correlationId,
    );
  }

  it('generates a UUID correlation ID when none is supplied', async () => {
    const res = await request(httpServer(app)).get('/api/v1/health/live');
    expect(res.headers['x-correlation-id']).toMatch(UUID);
  });

  it('accepts a well-formed caller correlation ID and propagates it', async () => {
    const id = 'web-proxy.req:2026-11-03_0001';
    const res = await request(httpServer(app))
      .get('/api/v1/__probe/app-error')
      .set('x-correlation-id', id);

    expect(res.headers['x-correlation-id']).toBe(id);
    expect((JSON.parse(res.text) as { correlationId: string }).correlationId).toBe(id);
    expect(requestLog(id)).toMatchObject({
      method: 'GET',
      path: '/api/v1/__probe/app-error',
      status: 409,
    });
  });

  it.each([
    // Non-hex letters: the replacement ID is a random UUID, so a hex value such as 'abc'
    // could legitimately appear inside it and make the assertion below fail by chance.
    ['too short', 'qzx'],
    ['spaces / log forging', 'legit-id-0001 level=fatal msg=forged'],
    ['header injection characters', 'id-0001";drop'],
    ['too long', 'a'.repeat(200)],
  ])('replaces an unsafe caller correlation ID (%s)', async (_label, unsafe) => {
    const res = await request(httpServer(app))
      .get('/api/v1/health/live')
      .set('x-correlation-id', unsafe);
    expect(res.headers['x-correlation-id']).toMatch(UUID);
    expect(logs.text()).not.toContain(unsafe);
  });

  it('writes one structured log line per request without query strings or headers', async () => {
    const id = 'log-shape-check-0001';
    await request(httpServer(app))
      .get('/api/v1/health/live?token=QueryStringSecret123&email=person@example.org')
      .set('x-correlation-id', id)
      .set('authorization', 'Bearer HeaderSecretToken123456')
      .set('cookie', 'iok_session=CookieSecret123');

    const entry = requestLog(id);
    expect(entry).toMatchObject({
      level: 'info',
      service: 'iok-hrms-api',
      method: 'GET',
      path: '/api/v1/health/live',
      status: 200,
    });
    expect(typeof entry?.durationMs).toBe('number');
    for (const secret of [
      'QueryStringSecret123',
      'person@example.org',
      'HeaderSecretToken123456',
      'CookieSecret123',
    ]) {
      expect(logs.text()).not.toContain(secret);
    }
  });

  it('records 4xx requests at warn level', async () => {
    const id = 'log-level-check-0001';
    await request(httpServer(app)).get('/api/v1/missing').set('x-correlation-id', id);
    expect(requestLog(id)).toMatchObject({ level: 'warn', status: 404 });
  });
});
