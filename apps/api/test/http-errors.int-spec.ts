import type { INestApplication } from '@nestjs/common';
import { PROBLEM_CONTENT_TYPE, problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpServer, LogCapture, startApp, testConfig } from './helpers.js';
import { ProbeModule } from './support/probe.module.js';

describe('standardized problem+json errors', () => {
  let app: INestApplication;
  const logs = new LogCapture();

  beforeAll(async () => {
    app = await startApp(testConfig({ REQUEST_BODY_LIMIT_KB: '1' }), {
      extraModules: [ProbeModule],
      logDestination: logs,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  function expectProblem(res: request.Response, status: number, code: string) {
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.status).toBe(status);
    expect(body.code).toBe(code);
    expect(body.correlationId).toBe(res.headers['x-correlation-id']);
    return body;
  }

  describe('unknown routes', () => {
    it.each([
      ['inside the API prefix', '/api/v1/does-not-exist'],
      ['outside the API prefix', '/does-not-exist'],
      ['the site root', '/'],
      ['another API version', '/api/v2/health/live'],
    ])('return JSON 404 ROUTE_NOT_FOUND %s', async (_label, path) => {
      const res = await request(httpServer(app)).get(path);
      const body = expectProblem(res, 404, 'ROUTE_NOT_FOUND');
      expect(body.type).toBe('urn:iok-hrms:problem:route-not-found');
      expect(res.text).not.toMatch(/<html|<pre>|Cannot GET/i);
    });

    it('returns JSON 404 for an unsupported method on a known path', async () => {
      const res = await request(httpServer(app)).delete('/api/v1/health/live');
      expectProblem(res, 404, 'ROUTE_NOT_FOUND');
    });
  });

  describe('request bodies', () => {
    it('rejects malformed JSON without echoing the body', async () => {
      const res = await request(httpServer(app))
        .post('/api/v1/__probe/items/0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d')
        .set('content-type', 'application/json')
        .send('{"password": "body-echo-marker", ');

      const body = expectProblem(res, 400, 'MALFORMED_JSON');
      expect(body.detail).toBe('The request body is not valid JSON.');
      expect(res.text).not.toContain('body-echo-marker');
      expect(logs.text()).not.toContain('body-echo-marker');
    });

    it('rejects bodies over the configured limit with 413', async () => {
      const res = await request(httpServer(app))
        .post('/api/v1/__probe/items/0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d')
        .set('content-type', 'application/json')
        .send(JSON.stringify({ name: 'x'.repeat(2048) }));

      expectProblem(res, 413, 'PAYLOAD_TOO_LARGE');
    });
  });

  describe('thrown errors', () => {
    it('renders AppException with its safe detail', async () => {
      const res = await request(httpServer(app)).get('/api/v1/__probe/app-error');
      const body = expectProblem(res, 409, 'CONFLICT');
      expect(body.title).toBe('Conflict');
      expect(body.detail).toBe('The record was changed by someone else.');
      expect(body.instance).toBe('/api/v1/__probe/app-error');
    });

    it('reduces framework exceptions to status and code, dropping their message', async () => {
      const res = await request(httpServer(app)).get('/api/v1/__probe/framework-error');
      const body = expectProblem(res, 403, 'FORBIDDEN');
      expect(body.detail).toBeUndefined();
      expect(res.text).not.toContain('payroll.override');
    });

    it('hides unexpected errors behind a generic 500', async () => {
      const res = await request(httpServer(app)).get('/api/v1/__probe/unexpected');
      const body = expectProblem(res, 500, 'INTERNAL_ERROR');

      expect(body.detail).toBeUndefined();
      for (const leak of [
        'SuperSecretDbPw',
        'postgresql://',
        'db.internal',
        'abc123',
        'at ',
        'Error:',
      ]) {
        expect(res.text).not.toContain(leak);
      }
    });

    it('logs unexpected errors server-side, redacted, with the correlation ID', async () => {
      const res = await request(httpServer(app))
        .get('/api/v1/__probe/unexpected')
        .set('x-correlation-id', 'trace-unexpected-0001');
      expect(res.status).toBe(500);

      const entry = logs.entries.find(
        (e) => e.event === 'http.unhandled_error' && e.correlationId === 'trace-unexpected-0001',
      );
      expect(entry).toBeDefined();
      const serialized = JSON.stringify(entry);
      expect(serialized).toContain('connect failed');
      expect(serialized).not.toContain('SuperSecretDbPw');
      expect(serialized).not.toContain('abc123');
    });
  });
});
