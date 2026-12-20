import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { PolicyList } from '@/components/attendance/policies/policy-list';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance policies' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides (organization-wide attendance.read or policies.manage).
  if (!perms.hasOrg('attendance.read') && !perms.hasOrg('attendance.policies.manage')) {
    return <NoAccess what="attendance policies" />;
  }
  return <PolicyList canManage={perms.hasOrg('attendance.policies.manage')} />;
}
