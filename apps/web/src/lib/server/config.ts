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

/**
 * Which request header carries the browser's address (see `forward.ts`):
 * `x-forwarded-for` (default; with WEB_TRUSTED_PROXY_HOPS) or `x-real-ip` (Railway's edge).
 */
export function webClientIpHeader(): 'x-forwarded-for' | 'x-real-ip' {
  const raw = process.env.WEB_CLIENT_IP_HEADER;
  if (raw === undefined || raw === '') return 'x-forwarded-for';
  if (raw === 'x-forwarded-for' || raw === 'x-real-ip') return raw;
  throw new Error('WEB_CLIENT_IP_HEADER must be x-forwarded-for or x-real-ip');
}

/**
 * Startup check of the web server's own settings (run once from `instrumentation.ts`).
 * Messages name the variable and the rule, never the value.
 *
 * Production builds (`next start`) must state both settings explicitly, so a deployment can
 * never silently fall back to a local default: the API address, and how many proxies in
 * front of this app are trusted for the client address.
 */
export function serverConfigProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  const production = env.NODE_ENV === 'production';
  const api = env.API_INTERNAL_URL;
  if (api === undefined || api.trim() === '') {
    if (production) problems.push('API_INTERNAL_URL is required (the private API origin)');
  } else {
    try {
      const url = new URL(api);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        problems.push('API_INTERNAL_URL must be an http(s) URL');
      } else if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
        problems.push('API_INTERNAL_URL must be an origin only (scheme, host and port)');
      }
    } catch {
      problems.push('API_INTERNAL_URL must be a valid URL');
    }
  }
  const hops = env.WEB_TRUSTED_PROXY_HOPS;
  if (hops === undefined || hops.trim() === '') {
    if (production) {
      problems.push(
        "WEB_TRUSTED_PROXY_HOPS is required: 1 behind Railway's edge, 0 with no proxy in front (see docs/DEPLOYMENT.md)",
      );
    }
  } else if (!/^[0-5]$/.test(hops)) {
    problems.push('WEB_TRUSTED_PROXY_HOPS must be a whole number from 0 to 5');
  }
  const header = env.WEB_CLIENT_IP_HEADER;
  if (header !== undefined && header !== '') {
    if (header !== 'x-forwarded-for' && header !== 'x-real-ip') {
      problems.push('WEB_CLIENT_IP_HEADER must be x-forwarded-for or x-real-ip');
    } else if (header === 'x-real-ip' && !(hops !== undefined && /^[1-5]$/.test(hops))) {
      // x-real-ip is only meaningful behind a trusted edge proxy; with 0 hops nothing is trusted.
      problems.push('WEB_CLIENT_IP_HEADER=x-real-ip requires WEB_TRUSTED_PROXY_HOPS of 1 or more');
    }
  }
  return problems;
}
