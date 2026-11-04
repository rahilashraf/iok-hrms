import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/** Confirmation tokens are valid for 10 minutes (ARCHITECTURE §4.8). */
export const DUPLICATE_TOKEN_TTL_MS = 10 * 60_000;

export interface DuplicateTokenClaims {
  /** The signed-in actor who saw the candidates. */
  readonly actorUserId: string;
  /** SHA-256 of the create request without the confirmation fields. */
  readonly requestHash: string;
  /** SHA-256 of the sorted candidate ids and their matched rules at the time of the 409. */
  readonly candidatesHash: string;
  readonly expiresAt: number;
}

/**
 * Stateless, tamper-evident confirmation token for `409 POSSIBLE_DUPLICATE`, signed with a key
 * derived (HKDF, own label) from the configured server secret. It is bound to the actor, the
 * exact request and the exact candidate set:
 *
 * - **Single use:** once the confirmed Person exists it is itself a candidate of the same
 *   request, so the candidate set (and its hash) changes and the token no longer verifies.
 * - **No stale confirmation:** a new matching record, or any change to the matched rules,
 *   changes the candidate set and voids the token.
 * - **No authority in the token:** the API re-evaluates authorization and candidate visibility
 *   when the token is used; the token only proves that this actor was shown this exact set.
 */
export class DuplicateTokens {
  private readonly key: Buffer;

  constructor(secret: Buffer) {
    this.key = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), 'iok-hrms person duplicate confirmation v1', 32),
    );
  }

  issue(claims: DuplicateTokenClaims): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }

  /** The claims of a genuine, unexpired token; null otherwise. */
  verify(token: string, nowMs: number): DuplicateTokenClaims | null {
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
      if (!isClaims(claims) || claims.expiresAt <= nowMs) return null;
      return claims;
    } catch {
      return null;
    }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isClaims(value: unknown): value is DuplicateTokenClaims {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.actorUserId === 'string' &&
    typeof v.requestHash === 'string' &&
    typeof v.candidatesHash === 'string' &&
    typeof v.expiresAt === 'number'
  );
}
