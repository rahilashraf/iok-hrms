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

/**
 * Kiosk device routes (Phase 4, Batch 4.7A; OPEN-DECISIONS §0e "Batch 4.7 forwarder").
 *
 * The kiosk app is a separate client class (API-CONTRACTS §1): its requests are authenticated
 * only by the device signature over the method, the canonical path, the raw body bytes, the
 * nonce and the interaction-token digest (IOK-KIOSK-V2). So for these routes, and only these:
 *
 * - the five `X-Kiosk-*` headers are relayed unchanged (on every other route they are dropped);
 * - the session cookie and CSRF token are never relayed, and `Set-Cookie` never comes back, so a
 *   kiosk request can never carry or obtain a user session ("a kiosk PIN is not a user session");
 *   nor is an unsigned `Idempotency-Key` (the kiosk's key is inside the signed body);
 * - the path must be one of the exact, lower-case device routes (anything else: 404), and a query
 *   string is refused (the API refuses it too; the signed text carries no query);
 * - the body bytes are relayed exactly as received (never re-serialized), as for every route.
 *
 * The forwarder authenticates nothing itself: the API verifies every signature, nonce, device
 * status and interaction token. This boundary only guarantees the signed material arrives intact
 * and that kiosk credentials and session credentials never travel together.
 */
export const KIOSK_DEVICE_ROUTES = new Set([
  'kiosk/enroll',
  'kiosk/rotate',
  'kiosk/nonce',
  'kiosk/heartbeat',
  'kiosk/identify',
  'kiosk/end-interaction',
  'kiosk/actions',
]);

/** Device-signature headers (contracts `KIOSK_HEADERS`), relayed on kiosk routes only. */
const KIOSK_REQUEST_HEADERS = [
  'x-kiosk-device',
  'x-kiosk-credential-version',
  'x-kiosk-nonce',
  'x-kiosk-signature',
  'x-kiosk-interaction',
] as const;

/**
 * Never relayed on a kiosk route: the session credentials, and `Idempotency-Key` (the kiosk's key
 * lives inside the signed body; BATCH-4.2-NOTES §9, BATCH-4.3A-NOTES §10).
 */
const KIOSK_STRIPPED_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'x-csrf-token',
  'idempotency-key',
]);

/** Whether the request addresses the kiosk namespace (in any letter case). */
export function isKioskPath(segments: readonly string[]): boolean {
  return (segments[0] ?? '').toLowerCase() === 'kiosk';
}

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

/**
 * The browser's address from a single-valued `X-Real-IP` header set by the edge proxy, or null.
 *
 * Railway's edge documents `X-Real-IP` as the client's remote address; its `X-Forwarded-For`
 * chain ends in a Railway proxy address instead (production finding, D-4/D-8). Only exactly one
 * IPv4 or IPv6 literal is accepted. Anything else (missing, empty, a list or a duplicated header,
 * which Fetch joins with ", ", a port, an IPv6 zone or brackets) yields null: nothing is forwarded
 * and the API falls back to this server as the client (one shared, stricter bucket; never an
 * address the caller chose). There is deliberately no fallback to `X-Forwarded-For`.
 *
 * This trusts the edge to overwrite any client-supplied `X-Real-IP`; that must be verified on
 * the deployment (docs/DEPLOYMENT.md, D-4) before this mode is relied on.
 */
export function realIpAddress(value: string | null): string | null {
  if (value === null) return null;
  const candidate = value.trim();
  if (candidate === '' || candidate.length > 45) return null;
  if (!/^[0-9A-Fa-f.:]+$/.test(candidate)) return null;
  const family = isIP(candidate);
  if (family === 4) return candidate;
  if (family !== 6) return null;
  // One spelling per address, so aliases of one client cannot be separate rate-limit keys:
  // the WHATWG URL parser compresses and lower-cases IPv6, and an IPv4-mapped address
  // (`::ffff:1.2.3.4`, `::ffff:102:304`, `0:0:0:0:0:ffff:1.2.3.4`) becomes plain IPv4.
  const canonical = new URL(`http://[${candidate}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1]!, 16);
  const low = parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

const MISSING_REAL_IP_REPORT_MS = 60_000;
let missingRealIp = 0;
let missingRealIpReportedAt = Number.NEGATIVE_INFINITY;

/**
 * In `x-real-ip` mode a request without a usable `X-Real-IP` is not refused (it falls back to
 * the shared web-server bucket), but if the edge ever stops setting the header, every user
 * would share one rate-limit bucket. Count it and warn at most once a minute; the log line
 * carries the running count only, never the header value.
 */
function noteMissingRealIp(): void {
  missingRealIp += 1;
  const now = Date.now();
  if (now - missingRealIpReportedAt < MISSING_REAL_IP_REPORT_MS) return;
  missingRealIpReportedAt = now;
  // eslint-disable-next-line no-console -- server-side operational signal for Railway's log (count only)
  console.warn(
    `[web] WEB_CLIENT_IP_HEADER=x-real-ip: request without a usable X-Real-IP, no client address forwarded (total since start: ${missingRealIp})`,
  );
}

/** Where the client address comes from (WEB_CLIENT_IP_HEADER). */
export type ClientIpHeader = 'x-forwarded-for' | 'x-real-ip';

export interface ForwardOptions {
  /** Proxies in front of this app whose X-Forwarded-For entries are trusted (Railway: 1). */
  readonly trustedProxyHops?: number;
  /**
   * `x-forwarded-for` (default): the `trustedProxyHops`-th entry from the right.
   * `x-real-ip`: only a single valid address in `X-Real-IP`; `X-Forwarded-For` is ignored.
   */
  readonly clientIpHeader?: ClientIpHeader;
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

  const kiosk = isKioskPath(segments);
  const search = new URL(request.url).search;
  if (kiosk) {
    // Exact canonical device routes only: no other spelling or letter case reaches the API with
    // device headers attached, and no query string (the signature covers no query).
    if (!KIOSK_DEVICE_ROUTES.has(segments.join('/'))) {
      return problem(404, 'ROUTE_NOT_FOUND', 'Route not found', 'No such API route.');
    }
    if (search !== '' || request.url.includes('?')) {
      return problem(400, 'BAD_REQUEST', 'Bad request', 'Kiosk routes take no query parameters.');
    }
  }

  const target = new URL(path, apiOrigin);
  target.search = search;

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    if (kiosk && KIOSK_STRIPPED_HEADERS.has(name)) continue;
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (kiosk) {
    for (const name of KIOSK_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  }
  const realIpMode = options.clientIpHeader === 'x-real-ip';
  const client = realIpMode
    ? realIpAddress(request.headers.get('x-real-ip'))
    : clientAddress(request.headers.get('x-forwarded-for'), options.trustedProxyHops ?? 0);
  if (client) headers.set('x-forwarded-for', client);
  else if (realIpMode) noteMissingRealIp();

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
  // A kiosk route never sets a cookie (it has no session); never relay one if it did.
  if (!kiosk) {
    for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
  }
  out.set('cache-control', 'no-store');
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}
