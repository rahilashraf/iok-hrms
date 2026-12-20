import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { PolicyDetail } from '@/components/attendance/policies/policy-detail';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance policy' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API decides what each reader sees.
  if (
    (!perms.hasOrg('attendance.read') && !perms.hasOrg('attendance.policies.manage')) ||
    !UUID.test(id)
  ) {
    return <NoAccess what="attendance policies" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading the policy" />}>
      <PolicyDetail
        key={id}
        id={id.toLowerCase()}
        canManage={perms.hasOrg('attendance.policies.manage')}
      />
    </Suspense>
  );
}
