import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { MySchedule } from '@/components/scheduling/my-schedule';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My schedule' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: /me/schedule decides (schedules.read covering the linked Person; 404 unlinked).
  if (!perms.has('schedules.read')) return <NoAccess what="your schedule" />;
  return (
    <Suspense fallback={<Spinner label="Loading your schedule" />}>
      <MySchedule />
    </Suspense>
  );
}
