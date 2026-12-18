import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { ExceptionsQueue } from '@/components/attendance/review/exceptions-queue';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance exceptions' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides which exceptions each reader sees, and how much.
  if (!perms.hasUnit('attendance.read')) return <NoAccess what="attendance exceptions" />;
  return <ExceptionsQueue />;
}
