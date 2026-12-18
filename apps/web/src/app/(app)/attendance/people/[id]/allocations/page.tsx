import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { AllocationDecisions } from '@/components/attendance/review/allocation-decisions';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: a person's name never goes into the page title.
export const metadata: Metadata = { title: 'Allocation decisions' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Allocation decisions are organization-only (AT85). Usability only: the API decides.
  if (!perms.hasOrg('attendance.read') || !UUID.test(id)) {
    return <NoAccess what="allocation decisions" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading allocation decisions" />}>
      <AllocationDecisions key={id} personId={id.toLowerCase()} />
    </Suspense>
  );
}
