import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readApi } from './api-read';

// BL6: only 401 means "signed out". Every other failure is "unavailable", so a rate-limited,
// failing or unreachable API never sends a signed-in visitor back to the sign-in page.
const schema = z.object({ id: z.string() });

const respond =
  (status: number, body: unknown = { id: 'u1' }) =>
  () =>
    Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );

describe('readApi', () => {
  it('returns the parsed value for a valid 200 response', async () => {
    expect(await readApi(respond(200), schema)).toEqual({ kind: 'ok', value: { id: 'u1' } });
  });

  it('treats 401 as unauthenticated', async () => {
    expect(await readApi(respond(401, { code: 'UNAUTHENTICATED' }), schema)).toEqual({
      kind: 'unauthenticated',
    });
  });

  it.each([400, 403, 404, 408, 409, 429, 500, 502, 503, 504])(
    'treats status %i as unavailable, not signed out',
    async (status) => {
      expect(await readApi(respond(status, { code: 'X' }), schema)).toEqual({
        kind: 'unavailable',
        reason: 'status',
        status,
      });
    },
  );

  it('treats a redirect (fetch with redirect: manual) as unavailable', async () => {
    const result = await readApi(
      () => Promise.resolve(new Response(null, { status: 302, headers: { location: '/x' } })),
      schema,
    );
    expect(result).toEqual({ kind: 'unavailable', reason: 'status', status: 302 });
  });

  it('treats a network failure as unavailable', async () => {
    const result = await readApi(() => Promise.reject(new TypeError('fetch failed')), schema);
    expect(result).toEqual({ kind: 'unavailable', reason: 'network' });
  });

  it('treats a body that is not JSON as unavailable', async () => {
    expect(await readApi(respond(200, '<html>proxy error</html>'), schema)).toEqual({
      kind: 'unavailable',
      reason: 'invalid-response',
      status: 200,
    });
  });

  it('treats a body that breaks the contract as unavailable', async () => {
    expect(await readApi(respond(200, { id: 42 }), schema)).toEqual({
      kind: 'unavailable',
      reason: 'invalid-response',
      status: 200,
    });
  });
});
