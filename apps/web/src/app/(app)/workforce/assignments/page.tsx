import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { Spinner } from '@/components/ui/feedback';
import { AssignmentsDirectory } from '@/components/workforce/assignments-directory';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Engagements & assignments' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API authorises every request.
  if (!perms.hasOrg('workforce.read')) return <NoAccess what="engagements and assignments" />;
  return (
    <Suspense fallback={<Spinner label="Loading assignments" />}>
      <AssignmentsDirectory />
    </Suspense>
  );
}
