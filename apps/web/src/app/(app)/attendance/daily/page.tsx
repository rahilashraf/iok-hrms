import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { DailyAttendance } from '@/components/attendance/lists/daily-attendance';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Daily attendance' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides who is listed for each reader, and how much each row shows.
  if (!perms.hasUnit('attendance.read')) return <NoAccess what="daily attendance" />;
  return (
    <Suspense fallback={<Spinner label="Loading daily attendance" />}>
      <DailyAttendance />
    </Suspense>
  );
}
