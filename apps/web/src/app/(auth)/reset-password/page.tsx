import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { OneTimeLinkFlow } from '@/components/auth/one-time-link-flow';

export const metadata: Metadata = { title: 'Set a new password' };

export default function ResetPasswordPage() {
  return (
    <AuthCard
      title="Set a new password"
      description="An administrator issued a password reset for your account."
    >
      <OneTimeLinkFlow kind="reset" />
    </AuthCard>
  );
}
