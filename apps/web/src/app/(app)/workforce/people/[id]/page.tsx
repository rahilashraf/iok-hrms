import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { Spinner } from '@/components/ui/feedback';
import { PersonProfile } from '@/components/workforce/person-profile';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: a person's name or protected detail never goes into the page title.
export const metadata: Metadata = { title: 'Person' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API authorises every request (hidden Persons are 404 there). From
  // Batch 2.9 program and supervisor-scoped readers may open the profiles their grants cover.
  if (!perms.hasUnit('workforce.read') || !UUID.test(id)) return <NoAccess what="this person" />;
  return (
    <Suspense fallback={<Spinner label="Loading the person" />}>
      <PersonProfile id={id} />
    </Suspense>
  );
}
