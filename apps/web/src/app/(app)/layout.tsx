import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/shell/app-shell';
import { effectiveAccess, sessionState } from '@/lib/server/session';

/**
 * Authenticated area. Navigation guard only: signed-out visitors go to sign in, and a
 * session that has not completed a required second factor never renders the app. The API
 * enforces the same rules (and permissions) on every request regardless.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const state = await sessionState();
  if (state.kind === 'signed-out') redirect('/login');
  if (state.kind === 'mfa-pending') redirect('/login?reason=mfa');
  const { session } = state;
  const access = await effectiveAccess();
  return (
    <AppShell
      user={{
        id: session.user.id,
        displayName: session.user.displayName,
        email: session.user.email,
      }}
      csrfToken={session.csrfToken}
      access={access}
    >
      {children}
    </AppShell>
  );
}
