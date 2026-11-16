import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { CalendarPage } from '@/components/scheduling/calendar-page';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Calendar' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API scopes every list and refuses every unauthorized request.
  if (!perms.hasUnit('schedules.read')) return <NoAccess what="the scheduling calendar" />;
  return (
    <Suspense fallback={<Spinner label="Loading the calendar" />}>
      <CalendarPage />
    </Suspense>
  );
}
