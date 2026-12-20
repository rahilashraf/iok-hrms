import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { KioskNetworks } from '@/components/attendance/kiosks/networks';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Location networks' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides (organization-wide kiosks.manage with MFA).
  if (!perms.hasOrg('kiosks.manage')) return <NoAccess what="kiosk networks" />;
  return (
    <Suspense fallback={<Spinner label="Loading" />}>
      <KioskNetworks />
    </Suspense>
  );
}
