import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { DayApprovals } from '@/components/attendance/review/day-approvals';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: a person's name never goes into the page title.
export const metadata: Metadata = { title: 'Day approvals' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API decides what each reader sees and may decide.
  if (!perms.hasUnit('attendance.read') || !UUID.test(id)) {
    return <NoAccess what="attendance approvals" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading approvals" />}>
      <DayApprovals key={id} personId={id.toLowerCase()} />
    </Suspense>
  );
}
