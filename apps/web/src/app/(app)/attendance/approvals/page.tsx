import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NoAccess } from '@/components/admin/no-access';
import { ApprovalsQueue } from '@/components/attendance/review/approvals-queue';
import { Spinner } from '@/components/ui/feedback';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance approvals' };

export default async function Page() {
  const perms = await currentPermissions();
  // Usability only: the API decides which assignment-days each reader sees and may decide.
  if (!perms.hasUnit('attendance.read')) return <NoAccess what="attendance approvals" />;
  return (
    <Suspense fallback={<Spinner label="Loading approvals" />}>
      <ApprovalsQueue />
    </Suspense>
  );
}
