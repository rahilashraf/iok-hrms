import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { LegalEmployerView } from '@/components/organization/legal-employer-view';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Legal employer' };

export default async function LegalEmployerPage() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('organization.read')) return <NoAccess what="the legal employer" />;
  return <LegalEmployerView />;
}
