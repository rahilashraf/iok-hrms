import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { OrganizationOverview } from '@/components/organization/organization-overview';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Organization' };

export default async function OrganizationPage() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('organization.read')) return <NoAccess what="the organization" />;
  return <OrganizationOverview />;
}
