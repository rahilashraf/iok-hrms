import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { PersonTimesheet } from '@/components/attendance/lists/person-timesheet';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: a person's name never goes into the page title.
export const metadata: Metadata = { title: 'Timesheet' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API decides coverage on each date, visibility and protection.
  if (!perms.hasUnit('attendance.read') || !UUID.test(id)) {
    return <NoAccess what="this timesheet" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading timesheet" />}>
      <PersonTimesheet key={id} personId={id.toLowerCase()} />
    </Suspense>
  );
}
