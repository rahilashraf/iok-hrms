import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { RecoveryForm } from '@/components/auth/recovery-form';

export const metadata: Metadata = { title: 'Use a recovery code' };

export default function RecoverPage() {
  return (
    <AuthCard
      title="Use a recovery code"
      description="If you cannot use your authenticator app, enter one of your recovery codes."
    >
      <RecoveryForm />
    </AuthCard>
  );
}
