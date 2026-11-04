import { isIP } from 'node:net';

/** A valid IP literal for an `inet` column, without the IPv4-mapped IPv6 prefix; else null. */
export function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  return isIP(plain) ? plain : null;
}

function expandIpv6(address: string): string[] {
  const [head = '', tail] = address.split('::');
  const headGroups = head === '' ? [] : head.split(':');
  const tailGroups = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - headGroups.length - tailGroups.length;
  return [...headGroups, ...Array<string>(Math.max(0, missing)).fill('0'), ...tailGroups];
}

/**
 * Coarse location for showing people their own sessions: the /24 of an IPv4 address
 * (`203.0.113.x`) or the /48 of an IPv6 address (`2001:db8:1::/48`).
 */
export function approximateIp(ip: string | null): string | null {
  const normalized = normalizeIp(ip ?? undefined);
  if (!normalized) return null;
  if (isIP(normalized) === 4) {
    return `${normalized.split('.').slice(0, 3).join('.')}.x`;
  }
  const groups = expandIpv6(normalized.split('%')[0] ?? normalized)
    .slice(0, 3)
    .map((group) => group.replace(/^0+(?=.)/, '').toLowerCase());
  return `${groups.join(':')}::/48`;
}

/**
 * The client address for rate limiting, audit and session records: `req.ip` (which honours
 * TRUST_PROXY_HOPS) when it is a valid IP literal, otherwise the socket peer. A malformed
 * forwarded value therefore never becomes a rate-limit key or a recorded address; it fails
 * safe to the nearest real peer (the web app forwarder, behind which all clients share a
 * bucket rather than choosing their own).
 */
export function clientIp(req: {
  readonly ip?: string | undefined;
  readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
}): string {
  return normalizeIp(req.ip) ?? normalizeIp(req.socket?.remoteAddress) ?? 'unknown';
}
