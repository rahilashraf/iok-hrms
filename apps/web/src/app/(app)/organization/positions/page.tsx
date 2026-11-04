import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { PositionsView } from '@/components/organization/positions-view';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Positions' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('organization.read')) return <NoAccess what="positions" />;
  return (
    <Suspense fallback={<Spinner label="Loading positions" />}>
      <PositionsView />
    </Suspense>
  );
}
