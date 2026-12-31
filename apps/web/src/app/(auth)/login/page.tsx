import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthCard } from '@/components/auth/auth-card';
import { Alert } from '@/components/ui/alert';
import { LoginForm } from '@/components/auth/login-form';
import { sessionState } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = await searchParams;
  // Already fully signed in: no need to sign in again.
  const state = await sessionState();
  if (state.kind === 'signed-in') redirect('/');
  return (
    <AuthCard
      title="Sign in"
      description="Use the email address and password for your IOK HRMS account."
      footer={
        <p className="text-ink-muted">
          Forgotten your password? Ask an administrator to send you a reset link.
        </p>
      }
    >
      {state.kind === 'unavailable' ? (
        <div className="mb-4">
          <Alert tone="warning" title="Service temporarily unavailable">
            IOK HRMS could not check your sign-in just now. If you were already signed in, you have
            not been signed out: wait a moment and reload the page.
          </Alert>
        </div>
      ) : null}
      <LoginForm reason={reason} />
    </AuthCard>
  );
}
