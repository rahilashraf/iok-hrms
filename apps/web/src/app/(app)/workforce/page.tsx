import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { Spinner } from '@/components/ui/feedback';
import { WorkforceDirectory } from '@/components/workforce/directory';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Workforce directory' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request. SELF access is My record, not this.
  if (!perms.hasOrg('workforce.read')) return <NoAccess what="the workforce directory" />;
  return (
    <Suspense fallback={<Spinner label="Loading the directory" />}>
      <WorkforceDirectory />
    </Suspense>
  );
}
