import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { Spinner } from '@/components/ui/feedback';
import { MyTeam } from '@/components/workforce/my-team';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My team' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API filters every list for the caller's grants. For holders of a
  // program or supervisor grant; SELF access is My record, organisation-wide the directory.
  if (!perms.hasScoped('workforce.read')) return <NoAccess what="your team" />;
  return (
    <Suspense fallback={<Spinner label="Loading your team" />}>
      <MyTeam />
    </Suspense>
  );
}
