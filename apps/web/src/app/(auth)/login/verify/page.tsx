import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { MfaVerifyForm } from '@/components/auth/mfa-verify-form';

export const metadata: Metadata = { title: 'Verify sign-in' };

export default function VerifyPage() {
  return (
    <AuthCard
      title="Two-step verification"
      description="Enter the code from your authenticator app."
    >
      <MfaVerifyForm />
    </AuthCard>
  );
}
