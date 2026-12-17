import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { MyAttendance } from '@/components/attendance/my-attendance';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My attendance' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: /me/attendance/day decides (SELF attendance.read on the linked Person).
  if (!perms.has('attendance.read')) return <NoAccess what="your attendance" />;
  return (
    <Suspense fallback={<Spinner label="Loading your attendance" />}>
      <MyAttendance />
    </Suspense>
  );
}
