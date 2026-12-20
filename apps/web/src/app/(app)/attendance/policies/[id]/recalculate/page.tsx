import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { RecalculateLoader } from '@/components/attendance/policies/policy-loaders';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Recalculate attendance' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API re-checks organization-wide attendance.policies.manage and MFA.
  if (!perms.hasOrg('attendance.policies.manage') || !UUID.test(id)) {
    return <NoAccess what="recalculating attendance" />;
  }
  return <RecalculateLoader key={id} id={id.toLowerCase()} />;
}
