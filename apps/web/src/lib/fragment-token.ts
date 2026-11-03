/** One-time tokens are 256-bit base64url (43 characters). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Read `#token=…` from a one-time link. The token travels in the URL fragment, which
 * browsers never send to servers or in Referer headers.
 */
export function tokenFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const token = params.get('token');
  return token && TOKEN.test(token) ? token : null;
}

/**
 * Read the token, then immediately remove the fragment from the address bar and history,
 * so it cannot be bookmarked, shared, shown in a screenshot or restored by Back.
 */
export function takeTokenFromLocation(): string | null {
  const token = tokenFromHash(window.location.hash);
  if (window.location.hash) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return token;
}
