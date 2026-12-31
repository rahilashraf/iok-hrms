import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { MyCorrectionRequests } from '@/components/attendance/my-correction-requests';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'My correction requests' };

export default async function Page() {
  const perms = await currentPermissions();
  if (!perms.has('attendance.read')) return <NoAccess what="your correction requests" />;
  return <MyCorrectionRequests />;
}
