import { isIP } from 'node:net';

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
  // Optional UUID on create routes; the API validates it (Phase 2, Batch 2.1).
  'idempotency-key',
  'origin',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'user-agent',
  'x-correlation-id',
  'x-csrf-token',
  // Not x-forwarded-for: it is client-controlled. See clientAddress().
] as const;

/** Response headers relayed to the browser (Set-Cookie handled separately). */
const RESPONSE_HEADERS = [
  'cache-control',
  // Document downloads (Batch 2.11): the API's attachment name, size and sandboxing policy.
  'content-disposition',
  'content-length',
  'content-security-policy',
  'content-type',
  'idempotency-replayed',
  'retry-after',
  'x-correlation-id',
  'x-content-type-options',
] as const;

/**
 * The browser's address, as the API should see it, or null.
 *
 * `X-Forwarded-For` arrives here with whatever the client wrote in it: Next.js keeps a
 * client-supplied value and only fills it in when absent, and edge proxies append the
 * address they saw to the right. So only the entry appended by the *nearest trusted proxy*
 * can be believed: with `trustedHops` proxies in front of this app, that is the
 * `trustedHops`-th entry from the right. Everything to its left could be forged.
 *
 * - 0 trusted hops (no proxy in front, e.g. local): forward nothing. The API then sees this
 *   server as the client: shared limits, but nothing a client can spoof.
 * - Fewer entries than trusted hops, or not an IP literal: forward nothing (fail closed).
 *
 * The API must then trust exactly one hop (this server): `TRUST_PROXY_HOPS=1`.
 */
export function clientAddress(forwardedFor: string | null, trustedHops: number): string | null {
  if (trustedHops < 1 || !forwardedFor) return null;
  const entries = forwardedFor.split(',').map((entry) => entry.trim());
  if (entries.length < trustedHops) return null;
  const candidate = entries[entries.length - trustedHops] ?? '';
  return isIP(candidate) ? candidate : null;
}

export interface ForwardOptions {
  /** Proxies in front of this app whose X-Forwarded-For entries are trusted (Railway: 1). */
  readonly trustedProxyHops?: number;
}

export const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']);
/**
 * The request body, or `null` as soon as it exceeds `limit` bytes (the stream is cancelled, so
 * nothing past the limit is buffered, with or without a Content-Length header).
 */
export async function readBounded(request: Request, limit: number): Promise<ArrayBuffer | null> {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export const MAX_BODY_BYTES = 1024 * 1024;
/**
 * Document uploads (Batch 2.11): one file of at most 10 MB plus the multipart framing and the
 * small metadata part, only for `multipart/form-data` POSTs to the two upload routes. The API
 * enforces the real limits (decision P29) and refuses anything else.
 */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 + 64 * 1024;
const UPLOAD_ROUTES = [
  /^people\/[0-9a-f-]{36}\/documents$/,
  /^documents\/[0-9a-f-]{36}\/versions$/,
] as const;

/** The body limit for this request: larger only for a multipart document upload. */
export function bodyLimitFor(
  method: string,
  segments: readonly string[],
  contentType: string | null,
): number {
  const path = segments.join('/');
  const multipart = (contentType ?? '').toLowerCase().startsWith('multipart/form-data');
  return method === 'POST' && multipart && UPLOAD_ROUTES.some((r) => r.test(path))
    ? MAX_UPLOAD_BYTES
    : MAX_BODY_BYTES;
}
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
  options: ForwardOptions = {},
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
  const client = clientAddress(
    request.headers.get('x-forwarded-for'),
    options.trustedProxyHops ?? 0,
  );
  if (client) headers.set('x-forwarded-for', client);

  let body: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const limit = bodyLimitFor(method, segments, request.headers.get('content-type'));
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > limit) {
      return problem(
        413,
        'PAYLOAD_TOO_LARGE',
        'Payload too large',
        'The request body is too large.',
      );
    }
    // Read with a running byte count: a body without Content-Length (chunked) is never
    // buffered past the limit (Batch 2.13, security review L2).
    const bounded = await readBounded(request, limit);
    if (bounded === null) {
      return problem(
        413,
        'PAYLOAD_TOO_LARGE',
        'Payload too large',
        'The request body is too large.',
      );
    }
    body = bounded;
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
