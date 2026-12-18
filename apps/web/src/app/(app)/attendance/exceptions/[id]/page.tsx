import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { ExceptionDetail } from '@/components/attendance/review/exception-detail';
import { currentPermissions } from '@/lib/server/guard';

// A generic title: a person's name never goes into the page title.
export const metadata: Metadata = { title: 'Attendance exception' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const perms = await currentPermissions();
  // Usability only: the API decides whether this exception is visible, and how much of it.
  if (!perms.hasUnit('attendance.read') || !UUID.test(id)) {
    return <NoAccess what="this exception" />;
  }
  return <ExceptionDetail key={id} exceptionId={id.toLowerCase()} />;
}
