import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { CorrectionQueue } from '@/components/attendance/review/correction-queue';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Correction requests' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides which requests each reviewer sees and may decide.
  if (!perms.hasUnit('attendance.manage')) return <NoAccess what="correction requests" />;
  return <CorrectionQueue />;
}
