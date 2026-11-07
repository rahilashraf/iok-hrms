'use client';

import type { EffectiveAccessResponse } from '@iok/contracts';
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { PermissionSet } from '@/lib/navigation';

interface SessionInfo {
  /** The signed-in account (administration of one's own account is refused by the API). */
  readonly userId: string;
  /** Session-bound CSRF token for state-changing requests. */
  readonly csrfToken: string;
  /** Effective permissions, for showing or hiding controls only (the API decides). */
  readonly perms: PermissionSet;
  /** Holds the built-in Owner role (only an Owner can grant Owner). */
  readonly isOwner: boolean;
  /** The caller's role grants with their scopes (Batch 2.9: My Team explains its coverage). */
  readonly roles: EffectiveAccessResponse['roles'];
}

const SessionContext = createContext<SessionInfo | null>(null);

/** Provided by the authenticated shell from the server-checked session. Memory only. */
export function SessionProvider({
  userId,
  csrfToken,
  access,
  children,
}: {
  userId: string;
  csrfToken: string;
  access: EffectiveAccessResponse | null;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({
      userId,
      csrfToken,
      perms: new PermissionSet(access),
      isOwner: access?.roles.some((r) => r.key === 'OWNER') ?? false,
      roles: access?.roles ?? [],
    }),
    [userId, csrfToken, access],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionInfo {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside the authenticated shell');
  return value;
}
