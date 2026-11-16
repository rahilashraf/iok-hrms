import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { TemplatesPage } from '@/components/scheduling/templates-page';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Schedule templates' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API scopes the list and refuses every unauthorized change.
  if (!perms.hasUnit('schedules.manage')) return <NoAccess what="schedule templates" />;
  return (
    <Suspense fallback={<Spinner label="Loading templates" />}>
      <TemplatesPage />
    </Suspense>
  );
}
