import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, apiRequest, authRedirectFor, NETWORK_ERROR_CODE } from './api-client';

// The browser `fetch` is replaced with a stub; the client's behaviour against the real API
// is covered end to end by the Playwright suite.
const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => fetchMock.mockReset());

function problem(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return new Response(
    JSON.stringify({
      type: `urn:iok-hrms:problem:${code}`,
      title: 'T',
      status,
      code,
      detail: `detail ${code}`,
      correlationId: 'cid-0',
      ...extra,
    }),
    { status, headers: { 'content-type': 'application/problem+json', ...headers } },
  );
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('apiRequest', () => {
  it('calls the same-origin path with cookies and validates the body with the contract schema', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ n: 1 }), { status: 200 }));
    const res = await apiRequest('/auth/me', { schema: z.object({ n: z.number() }) });
    expect(res).toEqual({ status: 200, data: { n: 1 }, replayed: false });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/auth/me');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.cache).toBe('no-store');
  });

  it('sends the CSRF token and JSON body on mutations', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await apiRequest('/auth/logout', { method: 'POST', body: { a: 1 }, csrfToken: 'csrf-1' });
    const init = fetchMock.mock.calls[0]![1]!;
    const headers = init.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-1');
    expect(headers['content-type']).toBe('application/json');
    expect(init.body).toBe('{"a":1}');
  });

  it('sends PUT with an Idempotency-Key only when asked, and never on GET', async () => {
    const key = crypto.randomUUID();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await apiRequest('/organization/identity', {
      method: 'PUT',
      body: { a: 1 },
      csrfToken: 'csrf-1',
      idempotencyKey: key,
    });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe(key);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await apiRequest('/x', { schema: z.object({}), idempotencyKey: key });
    expect(
      (fetchMock.mock.calls[1]![1]!.headers as Record<string, string>)['idempotency-key'],
    ).toBeUndefined();
  });

  it('reports a replayed idempotent response', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ n: 1 }), {
        status: 201,
        headers: { 'idempotency-replayed': 'true' },
      }),
    );
    const res = await apiRequest('/organization/programs', {
      method: 'POST',
      body: {},
      csrfToken: 'c',
      idempotencyKey: crypto.randomUUID(),
      schema: z.object({ n: z.number() }),
    });
    expect(res).toEqual({ status: 201, data: { n: 1 }, replayed: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a success body that does not match the contract', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ n: 'x' }), { status: 200 }));
    await expect(apiRequest('/x', { schema: z.object({ n: z.number() }) })).rejects.toThrow();
  });

  it('maps problem+json to ApiError by code, with field errors, correlation id and Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(
      problem(400, 'VALIDATION_FAILED', {
        correlationId: 'cid-1',
        errors: [{ location: 'body', path: 'password', message: 'Too short', code: 'too_small' }],
      }),
    );
    const validation = await rejection(apiRequest('/x', { method: 'POST', body: {} }));
    expect(validation).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      correlationId: 'cid-1',
    });
    expect(validation.fieldErrors).toEqual([
      { path: 'password', message: 'Too short', code: 'too_small' },
    ]);

    fetchMock.mockResolvedValueOnce(problem(429, 'RATE_LIMITED', {}, { 'retry-after': '42' }));
    const limited = await rejection(apiRequest('/x', { method: 'POST' }));
    expect(limited.retryAfter).toBe(42);
  });

  it('turns a non-problem error into a generic error without leaking the body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>stack trace</html>', { status: 500 }));
    const error = await rejection(apiRequest('/x', { method: 'POST' }));
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.detail).not.toContain('stack');
  });

  it('retries a GET once on network failure or 503, never a mutation', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiRequest('/auth/me');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(problem(503, 'SERVICE_UNAVAILABLE'));
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await apiRequest('/auth/me');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    const error = await rejection(apiRequest('/auth/login', { method: 'POST', body: {} }));
    expect(error.code).toBe(NETWORK_ERROR_CODE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('authRedirectFor', () => {
  const err = (code: string) => new ApiError(401, code, '', [], null, null);

  it('sends ended sessions and MFA-required sessions back to sign in', () => {
    expect(authRedirectFor(err('UNAUTHENTICATED'))).toBe('/login?reason=expired');
    expect(authRedirectFor(err('MFA_REQUIRED'))).toBe('/login?reason=mfa');
  });

  it('leaves other errors to the page', () => {
    expect(authRedirectFor(err('INVALID_CREDENTIALS'))).toBeNull();
    expect(authRedirectFor(new Error('x'))).toBeNull();
  });
});
