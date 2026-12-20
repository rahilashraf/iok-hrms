import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { PinSearch } from '@/components/attendance/kiosks/pin-admin';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Kiosk PINs' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides each Person (attendance.manage_pins covering every current
  // assignment, or organization-wide; never oneself; MFA).
  if (!perms.hasUnit('attendance.manage_pins')) return <NoAccess what="kiosk PINs" />;
  return (
    <Suspense fallback={<Spinner label="Loading" />}>
      <PinSearch />
    </Suspense>
  );
}
