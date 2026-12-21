import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { ProgramTimesheets } from '@/components/attendance/lists/program-timesheets';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';
import { programTimesheetsVisible } from '@/lib/navigation';

export const metadata: Metadata = { title: 'Program timesheets' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: organization-wide or program attendance readers; the API decides.
  if (!programTimesheetsVisible(perms)) return <NoAccess what="program timesheets" />;
  return (
    <Suspense fallback={<Spinner label="Loading timesheets" />}>
      <ProgramTimesheets />
    </Suspense>
  );
}
