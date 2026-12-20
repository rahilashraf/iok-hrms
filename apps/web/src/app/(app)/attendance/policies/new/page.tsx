import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { PolicyForm } from '@/components/attendance/policies/policy-form';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'New attendance policy' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API re-checks organization-wide attendance.policies.manage and MFA.
  if (!perms.hasOrg('attendance.policies.manage')) {
    return <NoAccess what="creating attendance policies" />;
  }
  return <PolicyForm />;
}
