import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { TimetablePage } from '@/components/scheduling/timetable-page';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Timetables' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API scopes the timetable and refuses every unauthorized change.
  if (!perms.hasUnit('schedules.read')) return <NoAccess what="timetables" />;
  return (
    <Suspense fallback={<Spinner label="Loading timetables" />}>
      <TimetablePage />
    </Suspense>
  );
}
