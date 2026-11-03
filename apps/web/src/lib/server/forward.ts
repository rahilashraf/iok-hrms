/**
 * Same-origin forwarding of `/api/v1/*` to the private NestJS API (decision Q9).
 *
 * Not an open proxy: the destination is fixed (API_INTERNAL_URL) and always under
 * `/api/v1/`; path segments are validated (no `..`, encoded slashes or odd characters);
 * request and response headers are copied from explicit allowlists only. Bodies, methods,
 * status codes and `application/problem+json` errors pass through unchanged, and every
 * response is marked non-cacheable.
 */

/** Request headers the API needs (session cookie, CSRF, Origin/Fetch-Metadata checks…). */
const REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'cookie',
  'origin',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'user-agent',
  'x-correlation-id',
  'x-csrf-token',
  // Set by the platform's edge proxy (Railway) in front of this app; the API trusts it
  // only as far as TRUST_PROXY_HOPS allows.
  'x-forwarded-for',
] as const;

/** Response headers relayed to the browser (Set-Cookie handled separately). */
const RESPONSE_HEADERS = [
  'cache-control',
  'content-type',
  'retry-after',
  'x-correlation-id',
  'x-content-type-options',
] as const;

export const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']);
export const MAX_BODY_BYTES = 1024 * 1024;
const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/** The validated target path, or null for anything that is not a plain API path. */
export function targetPath(segments: readonly string[]): string | null {
  if (segments.length === 0 || segments.length > 16) return null;
  for (const segment of segments) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') return null;
  }
  return `/api/v1/${segments.join('/')}`;
}

function problem(status: number, code: string, title: string, detail: string): Response {
  const type = `urn:iok-hrms:problem:${code.toLowerCase().replace(/_/g, '-')}`;
  const correlationId = crypto.randomUUID();
  return new Response(JSON.stringify({ type, title, status, code, detail, correlationId }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' },
  });
}

export async function forward(
  request: Request,
  segments: readonly string[],
  apiOrigin: URL,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return problem(
      405,
      'METHOD_NOT_ALLOWED',
      'Method not allowed',
      'This method is not supported.',
    );
  }
  const path = targetPath(segments);
  if (!path) return problem(404, 'ROUTE_NOT_FOUND', 'Route not found', 'No such API route.');

  const target = new URL(path, apiOrigin);
  target.search = new URL(request.url).search;

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  let body: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) {
      return problem(
        413,
        'PAYLOAD_TOO_LARGE',
        'Payload too large',
        'The request body is too large.',
      );
    }
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) {
      return problem(
        413,
        'PAYLOAD_TOO_LARGE',
        'Payload too large',
        'The request body is too large.',
      );
    }
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method,
      headers,
      body,
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch {
    // Never echo the internal address or the error (it could reveal private topology).
    return problem(
      503,
      'SERVICE_UNAVAILABLE',
      'Service unavailable',
      'The service is temporarily unavailable. Please try again.',
    );
  }

  const out = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
  out.set('cache-control', 'no-store');
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}
