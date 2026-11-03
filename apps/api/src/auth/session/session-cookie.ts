import type { CookieOptions, Request, Response } from 'express';
import type { AppConfig } from '../../config/app-config.js';
import { isWellFormedSessionToken } from './session-token.js';

type SessionCookieConfig = AppConfig['auth']['session'];

/**
 * Cookie attributes:
 * - HttpOnly: unreadable by page scripts.
 * - SameSite=Lax: not sent on cross-site subrequests or form POSTs.
 * - Path=/ and no Domain: host-only (required for the `__Host-` prefix).
 * - Secure in production, with the `__Host-iok_session` name, which browsers only accept
 *   from HTTPS, host-only and Path=/. Over local plain HTTP the cookie is `iok_session`
 *   without Secure; production configuration rejects that mode.
 */
function baseOptions(config: SessionCookieConfig): CookieOptions {
  return { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' };
}

export function setSessionCookie(
  res: Response,
  config: SessionCookieConfig,
  token: string,
  absoluteExpiresAt: Date,
): void {
  res.cookie(config.cookieName, token, { ...baseOptions(config), expires: absoluteExpiresAt });
}

export function clearSessionCookie(res: Response, config: SessionCookieConfig): void {
  res.clearCookie(config.cookieName, baseOptions(config));
}

/**
 * The session token from the Cookie header, or undefined. Parsed directly (no cookie
 * middleware). If several cookies share the name, none is trusted.
 */
export function readSessionToken(req: Request, config: SessionCookieConfig): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;

  const values: string[] = [];
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === config.cookieName) {
      values.push(part.slice(separator + 1).trim());
    }
  }
  if (values.length !== 1) return undefined;
  const [token] = values;
  return token !== undefined && isWellFormedSessionToken(token) ? token : undefined;
}
