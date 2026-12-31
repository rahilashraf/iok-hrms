import 'server-only';
import {
  type AuthSessionResponse,
  authSessionResponseSchema,
  type EffectiveAccessResponse,
  effectiveAccessResponseSchema,
  type MfaStatusResponse,
  mfaStatusResponseSchema,
} from '@iok/contracts';
import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import type { z } from 'zod';
import { type ApiReadResult, readApi } from './api-read';
import { apiInternalUrl } from './config';

export type SessionState =
  | { readonly kind: 'signed-out' }
  /**
   * The API could not say whether this visitor is signed in (rate limited, a server error,
   * unreachable or an unexpected response). Not the same as signed out: pages show a
   * "temporarily unavailable" message instead of sending the visitor to sign in (BL6).
   */
  | { readonly kind: 'unavailable' }
  /** Signed in, but the account requires a second factor this session has not proved. */
  | { readonly kind: 'mfa-pending'; readonly session: AuthSessionResponse }
  | { readonly kind: 'signed-in'; readonly session: AuthSessionResponse };

/**
 * Server-side calls to the private API on behalf of the current request, forwarding only
 * its cookie (the session). Used for navigation decisions; the API remains the authority
 * on every request the browser makes.
 */
async function apiRead<S extends z.ZodType>(
  path: string,
  schema: S,
): Promise<ApiReadResult<z.output<S>>> {
  const cookieHeader = (await cookies()).toString();
  // No cookie at all: certainly signed out; the API is not asked.
  if (!cookieHeader) return { kind: 'unauthenticated' };
  const incoming = await headers();
  return readApi(
    () =>
      fetch(new URL(`/api/v1${path}`, apiInternalUrl()), {
        headers: {
          cookie: cookieHeader,
          accept: 'application/json',
          ...(incoming.get('user-agent') ? { 'user-agent': incoming.get('user-agent') ?? '' } : {}),
        },
        cache: 'no-store',
        redirect: 'manual',
      }),
    schema,
  );
}

/** The value, or null for any failure (callers that only decorate a page). */
async function apiGet<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
  const result = await apiRead(path, schema);
  return result.kind === 'ok' ? result.value : null;
}

/** One `/auth/me` per request, shared by layouts and pages. */
export const sessionState = cache(async function sessionState(): Promise<SessionState> {
  const result = await apiRead('/auth/me', authSessionResponseSchema);
  if (result.kind === 'unauthenticated') return { kind: 'signed-out' };
  if (result.kind === 'unavailable') return { kind: 'unavailable' };
  const session = result.value;
  if (session.mfa.required && !session.mfa.verified) return { kind: 'mfa-pending', session };
  return { kind: 'signed-in', session };
});

export const effectiveAccess = cache(
  function effectiveAccess(): Promise<EffectiveAccessResponse | null> {
    return apiGet('/access/me', effectiveAccessResponseSchema);
  },
);

export function mfaStatus(): Promise<MfaStatusResponse | null> {
  return apiGet('/auth/mfa', mfaStatusResponseSchema);
}
