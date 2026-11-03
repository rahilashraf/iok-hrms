import type { NextFunction, Request, Response } from 'express';
import { AppException } from '../errors/app-exception.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Fetch Metadata values a legitimate browser request can carry for this same-origin API. */
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

/**
 * First line of CSRF defence, for every state-changing request including sign-in
 * (login CSRF) and unknown routes:
 *
 * - `Origin`, when present, must be one of the configured app origins. Browsers send it on
 *   every cross-origin request and on all POSTs, so a cross-site form or fetch is rejected.
 * - `Sec-Fetch-Site`, when present, must be `same-origin` (or `none` for user-initiated
 *   navigation). This also rejects `same-site` sibling subdomains.
 * - Requests with neither header come from non-browser clients, which cannot carry a
 *   victim's cookies. Authenticated requests still need the session-bound CSRF token.
 *
 * The web app reaches the API through its same-origin proxy (decision Q9), so browsers
 * report `same-origin` and the app's own Origin.
 */
export function originCheckMiddleware(allowedOrigins: readonly string[]) {
  const allowed = new Set(allowedOrigins);
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    if (
      (origin !== undefined && !allowed.has(origin)) ||
      (fetchSite !== undefined && !ALLOWED_FETCH_SITES.has(fetchSite))
    ) {
      next(new AppException('CSRF_REJECTED', { detail: 'Cross-origin request rejected.' }));
      return;
    }
    next();
  };
}
