import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { PublicationCentre } from '@/components/scheduling/publication-centre';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Publication Centre' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides what each caller may preview and publish.
  if (!perms.hasUnit('schedules.publish')) return <NoAccess what="the Publication Centre" />;
  return (
    <Suspense fallback={<Spinner label="Loading the Publication Centre" />}>
      <PublicationCentre />
    </Suspense>
  );
}
