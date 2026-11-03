import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/auth-card';
import { RecoveryCodesView } from '@/components/auth/recovery-codes-view';

export const metadata: Metadata = { title: 'Recovery codes' };

export default function RecoveryCodesPage() {
  return (
    <AuthCard title="Your recovery codes">
      <RecoveryCodesView />
    </AuthCard>
  );
}
