import type { z } from 'zod';

/**
 * Outcome of a server-side read from the private API.
 *
 * Only `401` means "no valid session". Every other failure (rate limiting, server errors,
 * an unreachable API, a redirect or a response that does not match the contract) is
 * `unavailable`: the visitor may well be signed in, so the web app must not send them to
 * sign in again (BL6).
 */
export type ApiReadResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'unauthenticated' }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'network' | 'status' | 'invalid-response';
      readonly status?: number;
    };

/** Runs `request` and classifies its outcome. Never throws. */
export async function readApi<S extends z.ZodType>(
  request: () => Promise<Response>,
  schema: S,
): Promise<ApiReadResult<z.output<S>>> {
  let res: Response;
  try {
    res = await request();
  } catch {
    return { kind: 'unavailable', reason: 'network' };
  }
  if (res.status === 401) return { kind: 'unauthenticated' };
  if (!res.ok) return { kind: 'unavailable', reason: 'status', status: res.status };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'unavailable', reason: 'invalid-response', status: res.status };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return { kind: 'unavailable', reason: 'invalid-response', status: res.status };
  }
  return { kind: 'ok', value: parsed.data };
}
