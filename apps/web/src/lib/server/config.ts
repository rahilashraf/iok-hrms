import 'server-only';

/**
 * Server-only configuration. `API_INTERNAL_URL` is the private address of the NestJS API
 * (e.g. Railway private networking). It is read only on the server and never exposed to
 * browser JavaScript (no NEXT_PUBLIC_ prefix): browsers only ever see same-origin
 * `/api/v1/*` paths.
 */
export function apiInternalUrl(): URL {
  const raw = process.env.API_INTERNAL_URL ?? 'http://127.0.0.1:3001';
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('API_INTERNAL_URL must be an http(s) URL');
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('API_INTERNAL_URL must be an origin only (scheme, host and port)');
  }
  return url;
}

/**
 * How many proxies sit in front of this web app and append to `X-Forwarded-For` (Railway's
 * edge: 1; local: 0). Decides which forwarded address is believed; see `clientAddress()`.
 */
export function webTrustedProxyHops(): number {
  const raw = process.env.WEB_TRUSTED_PROXY_HOPS ?? '0';
  if (!/^[0-5]$/.test(raw))
    throw new Error('WEB_TRUSTED_PROXY_HOPS must be a whole number from 0 to 5');
  return Number(raw);
}
