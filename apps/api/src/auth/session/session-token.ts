import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 256 bits of CSPRNG output, base64url-encoded (43 characters). */
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Domain separation for the CSRF derivation, versioned so it can change later. */
const CSRF_CONTEXT = 'iok-hrms/csrf/v1';

export function generateSessionToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/** Cheap shape check so malformed cookies never reach the database. */
export function isWellFormedSessionToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** SHA-256 of the token: the only form stored. A database leak exposes no usable tokens. */
export function hashSessionToken(token: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(createHash('sha256').update(token, 'utf8').digest());
}

/**
 * Session-bound CSRF token: HMAC-SHA256 keyed by the session token.
 *
 * Deterministic for a session, so `GET /auth/me` can return it again without storing it;
 * unforgeable without the HttpOnly session cookie; and one-way, so it reveals nothing about
 * the session token. Rotates automatically whenever the session does.
 */
export function deriveCsrfToken(sessionToken: string): string {
  return createHmac('sha256', sessionToken).update(CSRF_CONTEXT).digest('base64url');
}

/** Constant-time string comparison (length is not secret here: tokens have fixed length). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
