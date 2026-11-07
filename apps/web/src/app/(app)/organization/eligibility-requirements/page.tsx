import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { EligibilityRequirementsView } from '@/components/documents/config-views';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Eligibility requirements' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('organization.read')) return <NoAccess what="eligibility requirements" />;
  return <EligibilityRequirementsView />;
}
