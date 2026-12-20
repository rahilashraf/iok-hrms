import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { RecalculationList } from '@/components/attendance/policies/recalculations';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance recalculations' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides (organization-wide attendance.read or policies.manage).
  if (!perms.hasOrg('attendance.read') && !perms.hasOrg('attendance.policies.manage')) {
    return <NoAccess what="attendance recalculations" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading recalculations" />}>
      <RecalculationList />
    </Suspense>
  );
}
