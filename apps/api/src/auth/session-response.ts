import type { AuthSessionResponse } from '@iok/contracts';
import type { AuthenticatedSession, AuthenticatedUser } from './auth-context.js';
import { deriveCsrfToken } from './session/session-token.js';

export interface MfaSessionState {
  readonly required: boolean;
  readonly enrolled: boolean;
}

/** Body of every response that establishes or describes a session. Never the token. */
export function sessionResponse(
  user: AuthenticatedUser,
  session: AuthenticatedSession,
  token: string,
  mfa: MfaSessionState,
): AuthSessionResponse {
  return {
    user: { id: user.id, email: user.email, displayName: user.displayName },
    session: {
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      idleExpiresAt: session.idleExpiresAt.toISOString(),
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
    },
    csrfToken: deriveCsrfToken(token),
    mfa: { ...mfa, verified: session.mfaVerifiedAt !== null },
  };
}
