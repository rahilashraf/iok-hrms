import type { INestApplication } from '@nestjs/common';
import { type FieldError, problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { httpServer, startApp } from './helpers.js';
import { ProbeModule, probeCalls } from './support/probe.module.js';

const VALID_ID = '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d';
const VALID_BODY = {
  name: 'Synthetic Person',
  email: 'person@example.org',
  password: 'a-long-test-passphrase',
};

describe('zod request validation', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await startApp(undefined, { extraModules: [ProbeModule] });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    probeCalls.items = 0;
  });

  async function post(id: string, query: Record<string, string>, body: unknown) {
    return request(httpServer(app))
      .post(`/api/v1/__probe/items/${id}`)
      .query(query)
      .send(body as object);
  }

  function fieldErrors(res: request.Response): FieldError[] {
    expect(res.status).toBe(400);
    const problem = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(problem.code).toBe('VALIDATION_FAILED');
    return problem.errors ?? [];
  }

  it('passes valid params, query and body through (with coercion)', async () => {
    const res = await post(VALID_ID, { limit: '10' }, VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: VALID_ID, limit: 10, name: 'Synthetic Person' });
    expect(probeCalls.items).toBe(1);
  });

  it('reports every invalid body field at once, without echoing values', async () => {
    const res = await post(VALID_ID, {}, { name: '', email: 'not-an-email', password: 'short' });
    const errors = fieldErrors(res);

    expect(errors.map((e) => `${e.location}:${e.path}`).sort()).toEqual(
      ['body:email', 'body:name', 'body:password'].sort(),
    );
    expect(res.text).not.toContain('not-an-email');
    expect(res.text).not.toContain('"short"');
  });

  it('rejects unknown body fields (strict schemas)', async () => {
    const errors = fieldErrors(await post(VALID_ID, {}, { ...VALID_BODY, isAdmin: true }));
    expect(errors).toEqual([
      expect.objectContaining({ location: 'body', path: '', code: 'unrecognized_keys' }),
    ]);
  });

  it('reports nested paths with dotted notation', async () => {
    const errors = fieldErrors(await post(VALID_ID, {}, { ...VALID_BODY, tags: ['ok', ''] }));
    expect(errors).toEqual([expect.objectContaining({ location: 'body', path: 'tags.1' })]);
  });

  it('rejects a missing body', async () => {
    const res = await request(httpServer(app)).post(`/api/v1/__probe/items/${VALID_ID}`);
    expect(fieldErrors(res)[0]).toMatchObject({ location: 'body' });
  });

  it('rejects invalid query values', async () => {
    const errors = fieldErrors(await post(VALID_ID, { limit: '500', mode: 'other' }, VALID_BODY));
    expect(errors.map((e) => `${e.location}:${e.path}`).sort()).toEqual([
      'query:limit',
      'query:mode',
    ]);
  });

  it('rejects unknown query parameters', async () => {
    const errors = fieldErrors(await post(VALID_ID, { debug: 'true' }, VALID_BODY));
    expect(errors[0]).toMatchObject({ location: 'query', code: 'unrecognized_keys' });
  });

  it('rejects invalid route parameters', async () => {
    const errors = fieldErrors(await post('not-a-uuid', {}, VALID_BODY));
    expect(errors).toEqual([expect.objectContaining({ location: 'params', path: 'id' })]);
  });

  it('never runs the handler when validation fails', async () => {
    await post('not-a-uuid', {}, VALID_BODY);
    await post(VALID_ID, { limit: '0' }, VALID_BODY);
    await post(VALID_ID, {}, { name: 'x' });
    expect(probeCalls.items).toBe(0);
  });
});
