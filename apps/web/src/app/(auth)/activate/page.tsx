import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { OneTimeLinkFlow } from '@/components/auth/one-time-link-flow';

export const metadata: Metadata = { title: 'Activate your account' };

export default function ActivatePage() {
  return (
    <AuthCard
      title="Activate your account"
      description="Choose a password to finish setting up your IOK HRMS account."
    >
      <OneTimeLinkFlow kind="activation" />
    </AuthCard>
  );
}
