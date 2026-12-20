import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { PinPerson } from '@/components/attendance/kiosks/pin-admin';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: the Person's name is never put in the document title.
export const metadata: Metadata = { title: 'Kiosk PIN' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ personId: string }> }) {
  const { personId } = await params;
  const perms = await currentPermissions();
  if (!perms.hasUnit('attendance.manage_pins') || !UUID.test(personId)) {
    return <NoAccess what="kiosk PINs" />;
  }
  return <PinPerson key={personId} personId={personId.toLowerCase()} />;
}
