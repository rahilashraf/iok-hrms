import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { OverlapsPage } from '@/components/scheduling/overlaps-page';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Overlaps' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API filters overlaps and approvals for the caller (S29).
  if (!perms.hasUnit('schedules.read')) return <NoAccess what="overlaps" />;
  return (
    <Suspense fallback={<Spinner label="Loading overlaps" />}>
      <OverlapsPage />
    </Suspense>
  );
}
