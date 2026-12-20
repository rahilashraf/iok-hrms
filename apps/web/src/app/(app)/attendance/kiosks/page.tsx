import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { DeviceList } from '@/components/attendance/kiosks/device-list';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Kiosk devices' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides (organization-wide kiosks.manage with MFA).
  if (!perms.hasOrg('kiosks.manage')) return <NoAccess what="kiosk devices" />;
  return <DeviceList />;
}
