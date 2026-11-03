import { WEB_LINK_PATHS } from '@iok/contracts';
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../auth/session/session-token.js';

/**
 * One-time tokens for invitations and password resets: 256 bits from the CSPRNG,
 * base64url. Only their SHA-256 hash is stored (a database leak exposes no usable link).
 */
export const generateOneTimeToken = generateSessionToken;
export const hashOneTimeToken = hashSessionToken;
export const isWellFormedOneTimeToken = isWellFormedSessionToken;

/**
 * Link into the web app with the token in the URL *fragment*: browsers never send fragments
 * to servers, so the token stays out of server, proxy and CDN access logs and Referer headers.
 */
export function buildAccountLink(
  publicUrl: string,
  kind: keyof typeof WEB_LINK_PATHS,
  token: string,
): string {
  return `${publicUrl}${WEB_LINK_PATHS[kind]}#token=${token}`;
}

/** `amina.rahman@example.org` → `a••••@example.org`: enough to recognise, not to harvest. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '••••';
  return `${email.slice(0, 1)}••••${email.slice(at)}`;
}
