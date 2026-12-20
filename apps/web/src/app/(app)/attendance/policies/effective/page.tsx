import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { EffectivePolicy } from '@/components/attendance/policies/effective-policy';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Effective attendance policy' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides which assignment and date each reader may resolve.
  if (!perms.hasUnit('attendance.read')) return <NoAccess what="attendance policies" />;
  return (
    <Suspense fallback={<Spinner label="Loading" />}>
      <EffectivePolicy />
    </Suspense>
  );
}
