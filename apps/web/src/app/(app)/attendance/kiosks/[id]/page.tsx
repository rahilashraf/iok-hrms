import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { DeviceDetail } from '@/components/attendance/kiosks/device-detail';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Kiosk device' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API decides (organization-wide kiosks.manage with MFA).
  if (!perms.hasOrg('kiosks.manage') || !UUID.test(id)) {
    return <NoAccess what="kiosk devices" />;
  }
  return (
    <Suspense fallback={<Spinner label="Loading the device" />}>
      <DeviceDetail key={id} id={id.toLowerCase()} />
    </Suspense>
  );
}
