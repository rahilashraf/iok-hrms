import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { EnrollFlow } from '@/components/auth/enroll-flow';

export const metadata: Metadata = { title: 'Set up two-step verification' };

export default function EnrollPage() {
  return (
    <AuthCard title="Set up two-step verification" description="One-time setup for your account.">
      <EnrollFlow />
    </AuthCard>
  );
}
