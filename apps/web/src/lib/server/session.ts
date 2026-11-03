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
import { apiInternalUrl } from './config';

export type SessionState =
  | { readonly kind: 'signed-out' }
  /** Signed in, but the account requires a second factor this session has not proved. */
  | { readonly kind: 'mfa-pending'; readonly session: AuthSessionResponse }
  | { readonly kind: 'signed-in'; readonly session: AuthSessionResponse };

/**
 * Server-side calls to the private API on behalf of the current request, forwarding only
 * its cookie (the session). Used for navigation decisions; the API remains the authority
 * on every request the browser makes.
 */
async function apiGet<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
  const cookieHeader = (await cookies()).toString();
  if (!cookieHeader) return null;
  const incoming = await headers();
  const res = await fetch(new URL(`/api/v1${path}`, apiInternalUrl()), {
    headers: {
      cookie: cookieHeader,
      accept: 'application/json',
      ...(incoming.get('user-agent') ? { 'user-agent': incoming.get('user-agent') ?? '' } : {}),
    },
    cache: 'no-store',
    redirect: 'manual',
  });
  if (!res.ok) return null;
  return schema.parse(await res.json());
}

/** One `/auth/me` per request, shared by layouts and pages. */
export const sessionState = cache(async function sessionState(): Promise<SessionState> {
  const session = await apiGet('/auth/me', authSessionResponseSchema);
  if (!session) return { kind: 'signed-out' };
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
