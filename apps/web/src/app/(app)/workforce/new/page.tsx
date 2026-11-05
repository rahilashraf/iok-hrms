import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { AddPersonForm } from '@/components/workforce/add-person';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Add person' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('workforce.manage')) return <NoAccess what="adding people" />;
  return <AddPersonForm />;
}
