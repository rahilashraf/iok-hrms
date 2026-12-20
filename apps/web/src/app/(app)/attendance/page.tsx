import type { Metadata } from 'next';
import { NoAccess } from '@/components/admin/no-access';
import { AttendanceHome } from '@/components/attendance/attendance-home';
import { programTimesheetsVisible } from '@/lib/navigation';
import { currentPermissions } from '@/lib/server/guard';

export const metadata: Metadata = { title: 'Attendance' };

export default async function Page() {
  const perms = await currentPermissions();
  // Readers of other people's attendance (ORGANIZATION, PROGRAM or supervisor scope).
  if (!perms.hasUnit('attendance.read')) return <NoAccess what="attendance administration" />;
  return (
    <AttendanceHome
      timesheets={programTimesheetsVisible(perms)}
      directory={perms.hasOrg('workforce.read')}
      team={perms.hasScoped('workforce.read')}
      corrections={perms.hasUnit('attendance.manage')}
      policies={perms.hasOrg('attendance.read') || perms.hasOrg('attendance.policies.manage')}
      kiosks={perms.hasOrg('kiosks.manage')}
      pins={perms.hasUnit('attendance.manage_pins')}
    />
  );
}
