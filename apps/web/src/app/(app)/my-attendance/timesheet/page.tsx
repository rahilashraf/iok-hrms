import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { MyTimesheet } from '@/components/attendance/lists/my-timesheet';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My timesheet' };

export default async function Page() {
  const perms = await currentPermissions();
  if (!perms.has('attendance.read')) return <NoAccess what="your timesheet" />;
  return (
    <Suspense fallback={<Spinner label="Loading your timesheet" />}>
      <MyTimesheet />
    </Suspense>
  );
}
