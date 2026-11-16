import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { CoverageBoard } from '@/components/scheduling/coverage-board';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Coverage Board' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API filters every request and field for the caller.
  if (!perms.hasUnit('schedules.read')) return <NoAccess what="the Coverage Board" />;
  return (
    <Suspense fallback={<Spinner label="Loading the Coverage Board" />}>
      <CoverageBoard />
    </Suspense>
  );
}
