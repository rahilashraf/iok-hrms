import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthCard } from '@/components/auth/auth-card';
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
  if ((await sessionState()).kind === 'signed-in') redirect('/');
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
      <LoginForm reason={reason} />
    </AuthCard>
  );
}
