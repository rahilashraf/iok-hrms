import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { RecalculationDetail } from '@/components/attendance/policies/recalculations';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance recalculation' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  if (
    (!perms.hasOrg('attendance.read') && !perms.hasOrg('attendance.policies.manage')) ||
    !UUID.test(id)
  ) {
    return <NoAccess what="attendance recalculations" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading the recalculation" />}>
      <RecalculationDetail key={id} id={id.toLowerCase()} />
    </Suspense>
  );
}
